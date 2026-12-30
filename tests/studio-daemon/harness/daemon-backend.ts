import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { vi } from 'vitest'
import { createRunResources, installEnvironmentStubs, releaseRunResources, srcPath, type BootedBackend, type Backend, type RunResources } from './backend'
import { DAEMON_BUNDLE, ELECTRON, daemonEnv, daemonSettled, keepLog, killTree, prepareDaemon, startDaemon, trackChild, waitForClientSession, writeStdlibManifest, type DaemonSpec } from './daemon-child'
import type { FakeElectron } from './electron-fake'
import { FENCE_PATH, removeTreeWithoutLinks, type TestEnv } from './env'
import { RELAY_HOST } from './relay-host'
import { closeProxy, proofLeaks, REMOTE_PROXY_HOST, startRemoteProxy, type RemoteProxy } from './remote-proxy'

/**
 * Studio on one daemon (daemon-child.ts): Studio main's daemon-mode handlers
 * in this process against the fake `electron`. Shutdown runs Studio's quit
 * path (end the client session), then kills the daemon.
 */

type DaemonModeModule = typeof import('../../../src/main/backend/daemon-mode/index')
type DaemonModeOptions = Parameters<DaemonModeModule['registerDaemonModeHandlers']>[0]

/** Studio main's modules, freshly loaded on the fake `electron` and the machine stubs. */
export async function loadStudio(electron: FakeElectron, resources: RunResources) {
  vi.resetModules()
  installEnvironmentStubs(electron, resources)
  const load = <T>(path: string) => import(/* @vite-ignore */ srcPath(path)) as Promise<T>
  return {
    load,
    daemonMode: await load<DaemonModeModule>('main/backend/daemon-mode/index.ts'),
    leases: await load<typeof import('../../../src/main/runtime/agent-lease')>('main/runtime/agent-lease.ts'),
    remoteConnector: await load<typeof import('../../../src/main/backend/daemon-mode/remote/connector')>('main/backend/daemon-mode/remote/connector.ts'),
  }
}

/** A stand-in for the codec of a saved token. */
export const tokenCodec = { available: () => true, encrypt: (p: string) => `safe:${Buffer.from(p).toString('base64')}`, decrypt: (s: string) => Buffer.from(s.slice(5), 'base64').toString() }

/** A connector to a daemon the harness started. */
export const connectorTo = (spec: DaemonSpec, pid: () => number | undefined) => Object.assign(
  async () => ({ baseUrl: spec.url, logFile: spec.logFile, description: `the test daemon pid ${pid()} on ${spec.url}`, source: { token: () => spec.token } }),
  { logFile: spec.logFile })

/** What Studio's main process gives daemon mode, the same with one runtime or two. */
export function studioOptions(electron: FakeElectron, spec: DaemonSpec) {
  return {
    // The OS keychain's shared owner-phrase entry is the test keychain file here, as for the daemon child.
    sharedMnemonic: () => ({
      read: () => {
        try { return (JSON.parse(readFileSync(spec.keychainFile, 'utf-8')) as Record<string, string>)['owner-mnemonic'] ?? null } catch { return null }
      },
      write: () => { throw new Error('studio-daemon harness: Studio main does not write the shared owner phrase in daemon mode') },
    }),
    hooks: {
      showMainWindow: () => { electron.openWindow(); return null },
      openFile: (filePath: string) => { electron.localCalls.push({ api: 'hooks.openFile', args: [filePath] }) },
    },
  } satisfies Partial<DaemonModeOptions>
}

/**
 * The renderer's daemon-side picker, as the harness answers it: the
 * scenario's native dialog script decides (what the user would pick there),
 * so one scenario drives both a native dialog (local) and the
 * picker (remote). Answered with REMOTE_PICKER_RESPOND, as the renderer does.
 */
function answerRemotePicker(electron: FakeElectron): void {
  electron.onPush((push) => {
    if (push.channel !== 'adf:remote:picker-request') return
    const request = push.args[0] as { requestId: string; kind: 'open-adf' | 'folder' | 'save-adf'; title: string }
    let answer: unknown = null
    if (request.kind === 'save-adf') {
      const saved = electron.dialogs.showSaveDialog?.({ title: request.title }) ?? { canceled: true }
      if (!saved.canceled && saved.filePath) {
        const file = saved.filePath.replace(/\\/g, '/')
        const slash = file.lastIndexOf('/')
        // The native save dialog asked before it returned an existing file.
        answer = { directory: saved.filePath.slice(0, slash), name: file.slice(slash + 1).replace(/\.adf$/i, ''), replace: true }
      }
    } else {
      const opened = electron.dialogs.showOpenDialog?.({ title: request.title, properties: [request.kind === 'folder' ? 'openDirectory' : 'openFile'] }) ?? { canceled: true, filePaths: [] }
      if (!opened.canceled && opened.filePaths[0]) answer = { path: opened.filePaths[0] }
    }
    const respond = electron.handlers.get('adf:remote:picker-respond')
    void Promise.resolve(respond?.(electron.ipcEvent(), request.requestId, answer)).catch(() => {})
  })
}

export interface DaemonBackendOptions {
  /**
   * Remote mode: Studio runs `mode: 'remote'` with the real remote
   * connector (transport rule, handshake) and reaches the daemon through a
   * loopback proxy that behaves like another machine's: it adds
   * X-Forwarded-For (the daemon then treats no request as local) and strips
   * X-ADF-Local-Proof. A proof seen by the proxy is a leak (Studio must
   * never send one remotely). No interface but loopback is bound.
   */
  remote?: boolean
  /**
   * Local mode: the connector also has Studio's `revive` (localDaemonConnector:
   * DaemonProcessController.ensure against the built bundle), so a daemon
   * that exited is started again by Studio itself. Its children are spawned
   * fenced (`--require fence.cjs`), on the same port, token, settings and
   * keychain, and are killed like the first one.
   */
  revivable?: boolean
}

/** The daemon backend's booted form: also lets a test kill and restart the daemon child. */
export interface BootedDaemonBackend extends BootedBackend {
  /** Hard-kill the daemon child (taskkill /T /F), as a crash or a Defender kill would. */
  killDaemon(): Promise<void>
  /** Start a new daemon child on the same port, settings and keychain; resolves once it answers /health. */
  restartDaemon(): Promise<void>
  /** The daemon child's pid now (another one after Studio started the daemon again). */
  daemonPid(): number | undefined
  /** Studio's daemon-mode handle (connection, session, bridge). */
  readonly handle: import('../../../src/main/backend/daemon-mode/index').DaemonModeHandle
  readonly electron: FakeElectron
}

export type DaemonBackend = Backend & { boot(env: TestEnv, electron: FakeElectron): Promise<BootedDaemonBackend> }

export function daemonBackend(options: DaemonBackendOptions = {}): DaemonBackend {
  return {
    name: options.remote ? 'remote' : 'daemon',
    async boot(env, electron) {
      const outside = env.createIsolatedDirectory('daemon')
      const spec = await prepareDaemon(env, { userDataDir: env.userDataDir, outside, extraEnv: options.remote ? { ADF_DAEMON_ALLOWED_HOSTS: REMOTE_PROXY_HOST } : {} })
      let daemon = await startDaemon(spec)
      let proxy: RemoteProxy | null = null
      const stop = async () => {
        await killTree(daemon.child, daemon.exited)
        if (proxy) await closeProxy(proxy)
      }

      const resources = createRunResources()
      let studio: Awaited<ReturnType<typeof loadStudio>>
      let handle: import('../../../src/main/backend/daemon-mode/index').DaemonModeHandle
      try {
        if (options.remote) {
          proxy = await startRemoteProxy(spec.port)
          env.allowPort(proxy.port)
        }
        studio = await loadStudio(electron, resources)
        let connect: import('../../../src/main/backend/daemon-mode/connection').DaemonConnector = connectorTo(spec, () => daemon.child.pid)
        if (proxy) {
          // The real remote connector, on a studio-backend.json config.
          connect = studio.remoteConnector.remoteDaemonConnector({
            v: 1, mode: 'remote', keepDaemonRunning: false,
            remote: { url: `http://127.0.0.1:${proxy.port}`, token: tokenCodec.encrypt(spec.token), allowInsecureHttp: false },
          }, tokenCodec)
        } else if (options.revivable) {
          // Studio's own local connector, for the revive only: the first daemon is the harness's.
          const connectors = await studio.load<typeof import('../../../src/main/backend/daemon-mode/connectors')>('main/backend/daemon-mode/connectors.ts')
          const local = connectors.localDaemonConnector({
            userDataDir: env.userDataDir,
            execPath: ELECTRON,
            daemonEntry: DAEMON_BUNDLE,
            env: daemonEnv(spec),
            processDeps: {
              // The controller's spawn, fenced as the harness's own child is; tracked so it is killed the same hard way.
              spawn: (command, args, spawnOptions) => {
                writeStdlibManifest(env.userDataDir)
                const child = spawn(command, ['--require', FENCE_PATH, ...args], { ...spawnOptions, windowsHide: true, env: { ...spawnOptions.env, NODE_OPTIONS: `--require "${FENCE_PATH.replace(/\\/g, '/')}"` } })
                daemon = { child, exited: trackChild(child) }
                return child
              },
            },
          })
          // Studio's revive, and its check before the token goes out again after a drop (the pid file names the listener).
          Object.assign(connect, { revive: local, verifyListener: local.verifyListener })
        }
        handle = studio.daemonMode.registerDaemonModeHandlers({
          ...studioOptions(electron, spec),
          ...(options.revivable ? { respawnDelayMs: 200 } : {}),
          mode: proxy ? 'remote' : 'local',
          userDataDir: env.userDataDir,
          connect,
          // Remote: the OAuth relay listens on RELAY_HOST, as on another computer's loopback (the
          // daemon's callback server holds 127.0.0.1); the fake MCP server's https page is on 127.0.0.1.
          ...(proxy ? { remoteOAuth: { bindHost: RELAY_HOST, allowPage: (url: URL) => url.hostname === '127.0.0.1' } } : {}),
        })
        if (proxy) answerRemotePicker(electron)
        electron.openWindow()
        if (!(await handle.ready)) throw new Error('studio-daemon harness: Studio daemon mode could not connect to the daemon child')
        await waitForClientSession(spec)
      } catch (err) {
        await stop()
        throw err
      }

      let leaks: string[] = []
      return {
        handle,
        electron,
        tokens: { 'the daemon token': spec.token },
        sent: proxy?.sent,
        daemonPid: () => daemon.child.pid,
        killDaemon: () => killTree(daemon.child, daemon.exited),
        async restartDaemon() {
          if (daemon.exited() === null) throw new Error('studio-daemon harness: restartDaemon with the daemon still running')
          daemon = await startDaemon(spec)
        },
        async shutdown() {
          try {
            await handle.shutdown()
            await studio.leases.resetProcessAgentLeases()
          } finally {
            await stop()
          }
          leaks = [...await releaseRunResources(resources), ...proofLeaks(proxy)]
          if (daemon.exited() === null) leaks.push(`daemon child pid ${daemon.child.pid} still running after taskkill`)
          keepLog(spec, String(daemon.child.pid))
          const links = removeTreeWithoutLinks(outside)
          if (links.length) leaks.push(`refusing to delete ${outside}; it contains links: ${links.join(', ')}`)
        },
        leaks: () => leaks,
        async usageOnDisk() {
          await daemonSettled(env, spec, proxy ? `http://127.0.0.1:${proxy.port}` : spec.url)
          await handle.clientSettings.flush()
        },
        ...(proxy ? { remoteAddress: `127.0.0.1:${proxy.port}` } : {}),
      }
    },
  }
}
