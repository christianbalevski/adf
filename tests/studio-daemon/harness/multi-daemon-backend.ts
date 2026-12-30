import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { createRunResources, releaseRunResources, srcPath, type BootedBackend, type Backend } from './backend'
import { connectorTo, loadStudio, studioOptions, tokenCodec } from './daemon-backend'
import { daemonSettled, keepLog, killTree, prepareDaemon, startDaemon, waitForClientSession, type DaemonChild, type DaemonSpec } from './daemon-child'
import type { FakeElectron } from './electron-fake'
import type { TestEnv } from './env'
import { createFixtureAgents, type FixtureAgent, type FixtureSpec } from './fixtures'
import { freePort } from './ports'
import { closeProxy, proofLeaks, REMOTE_PROXY_HOST, startRemoteProxy, type RemoteProxy } from './remote-proxy'

/**
 * Multi-daemon backend (docs/design/multi-runtime.md §9.1; README
 * "Multi-daemon backend"): Studio in local mode with a runtime set of two
 * built daemon bundles, each in its own fenced child process.
 *
 * - `local`: the run's own daemon on the run's user data, master token and
 *   local proof, exactly as daemonBackend().
 * - the remote (`remote:<name>`): a second daemon with its own isolated
 *   root (settings, user data, agents, lease registry, keychain file, temp),
 *   its own loopback port and mesh port. Studio reaches it through a
 *   loopback proxy that acts as the other computer (it forwards a public
 *   Host and X-Forwarded-For, so the daemon treats no request as local, and
 *   records any local proof as a leak). By default the proxy answers GET
 *   /remote/hello with the remote's name and fingerprint, and the saved
 *   token is the remote's master token: remote access is off there.
 *   `deviceToken`: remote access is on in the remote daemon (its probes
 *   replaced by the fenced test seam ADF_TEST_REMOTE_ACCESS_PROBES,
 *   src/main/daemon/remote-access/test-probes.ts), the proxy forwards the
 *   real hello, and the saved token is a device token the host issued.
 * - a saved connection for it in a Studio connections folder of its own
 *   (cli-remotes.json, its token in the run's file secret store:
 *   ADF_KEYCHAIN=0, ADF_SECRET_STORE=file), pinned to that fingerprint.
 *   Studio's connector is the real remote connector of a saved connection
 *   (savedConnectionTarget, the pin check, the handshake), and a
 *   SavedConnectionsCache on that folder syncs the runtime set, as
 *   main/index.ts does.
 *
 * Every daemon is killed the hard way (taskkill /T /F), never stopped.
 */

type ConnectionsModule = typeof import('../../../src/main/backend/connections')

export interface MultiDaemonOptions {
  /** The saved connection's name; the runtime id is `remote:<name>`. Default `host-1`. */
  remoteName?: string
  /** Agents in the remote's own agents folder. Default agent-2. */
  remoteFixtures?: readonly FixtureSpec[]
  /** Save the connection before Studio boots (default true); false: the test saves it while Studio runs. */
  savedAtBoot?: boolean
  /**
   * Keep only This computer's pushes: a push tagged with a runtime is dropped
   * as it arrives, so the assertions of a single-runtime scenario apply.
   */
  thisComputerOnly?: boolean
  /** Tools made restricted (an LLM call asks for approval) in every fixture agent of both runtimes. */
  restrictTools?: readonly string[]
  /** studio-backend.json keepDaemonRunning: This computer's daemon outlives Studio's quit (a test that quits Studio itself). */
  keepDaemonRunning?: boolean
  /**
   * Remote access on in the remote daemon (fenced probe seam), its real
   * /remote/hello, and a device token from POST /remote-access/devices as
   * the saved connection's token, instead of the master token.
   */
  deviceToken?: boolean
}

/** Mark tools restricted in an agent file before any daemon opens it. */
function restrictTools(filePath: string, tools: readonly string[]): void {
  const workspace = AdfWorkspace.open(filePath)
  try {
    const config = workspace.getAgentConfig()
    for (const name of tools) {
      const tool = config.tools.find((t) => t.name === name)
      if (tool) Object.assign(tool, { enabled: true, visible: true, restricted: true })
      else config.tools.push({ name, enabled: true, visible: true, restricted: true })
    }
    workspace.setAgentConfig(config)
  } finally {
    workspace.close()
  }
}

/** An agent window as the harness opens it: what was sent to it. */
export interface FakeAgentWindow {
  id: number
  pushes: Array<{ channel: string; args: unknown[] }>
}

export interface BootedMultiBackend extends BootedBackend {
  readonly handle: import('../../../src/main/backend/daemon-mode/index').DaemonModeHandle
  readonly electron: FakeElectron
  /** `remote:<name>`. */
  readonly remoteId: string
  readonly remoteName: string
  /** The remote's agents, in its own agents folder. */
  readonly remoteAgents: Record<string, FixtureAgent>
  readonly proxy: RemoteProxy
  /** Studio's saved connections (cli-remotes.json) and their token store. */
  readonly remotesEnv: NodeJS.ProcessEnv
  /** hooks.closeAgentWindow calls, in order. */
  readonly closedAgentWindows: Array<{ id: number; keep: boolean }>
  /** hooks.runtimeConnected calls, in order. */
  readonly connectedRuntimes: string[]
  /** `thisComputerOnly`: the tagged pushes left out, as they arrived (their channel and tag). */
  readonly droppedTagged: Array<{ channel: string; runtimeId: string }>
  /**
   * The remote stops answering mid-run: its open connections close and every
   * new one is never answered (`blackhole`), closed at once
   * (`refuseConnections`) or answered 502 (`gateway`).
   */
  stopRemote(how: 'blackhole' | 'refuseConnections' | 'gateway'): void
  /** Save the remote's connection (Studio's Add, `adf pair`): the cache follows the file. */
  saveRemote(): Promise<void>
  /** Forget it (Studio's Remove, `adf remotes forget`). */
  forgetRemote(): Promise<void>
  /** `deviceToken`: the device the host issued the saved token to. */
  readonly device: { id: string; token: string } | null
  /** `deviceToken`: revoke that device on the host (DELETE /remote-access/devices/:id, as Settings → Remote access there). */
  revokeDevice(): Promise<void>
  /** Hard-kill the remote daemon. */
  killRemote(): Promise<void>
  /** Another computer at the remote's address: a third daemon with its own root and fingerprint behind the same proxy. */
  replaceRemoteWithImpostor(): Promise<void>
  /** An agent window on `runtimeId` (default the remote), with a fresh webContents id. */
  openAgentWindow(runtimeId?: string | null): FakeAgentWindow
}

export interface MultiBackend extends Backend { boot(env: TestEnv, electron: FakeElectron): Promise<BootedMultiBackend> }

/**
 * A second daemon's root: its user data with a copy of the run's settings
 * (the identity fixture, the mock LLM provider) pointed at its own agents
 * folder, its fixture agents, and its own lease registry and temp folder.
 */
async function prepareRemote(env: TestEnv, label: string, fixtures: readonly FixtureSpec[], extraEnv: NodeJS.ProcessEnv): Promise<{ spec: DaemonSpec; agents: Record<string, FixtureAgent> }> {
  const root = env.createIsolatedDirectory(label)
  const userDataDir = join(root, 'user-data')
  const agentsDir = join(root, 'agents')
  const outside = join(root, 'daemon')
  for (const d of [userDataDir, agentsDir, outside, join(root, 'leases'), join(root, 'temp')]) mkdirSync(d, { recursive: true })
  const agents = createFixtureAgents({ ...env, agentsDir }, fixtures)
  const runSettings = JSON.parse(readFileSync(join(env.userDataDir, 'adf-settings.json'), 'utf-8')) as Record<string, unknown>
  const reviewed = { ...(runSettings.reviewedAgents as Record<string, string> | undefined), ...Object.fromEntries(Object.values(agents).map((a) => [a.id, 'accepted'])) }
  writeFileSync(join(userDataDir, 'adf-settings.json'), JSON.stringify({ ...runSettings, agentsFolder: agentsDir, trackedDirectories: [], reviewedAgents: reviewed }, null, 2))
  const spec = await prepareDaemon(env, { userDataDir, outside, extraEnv: {
    ADF_USER_DATA_DIR: userDataDir, ADF_LEASE_DIR: join(root, 'leases'), ADF_TEMP_DIR: join(root, 'temp'),
    ADF_DAEMON_STARTED_BY: 'cli', ADF_DAEMON_ALLOWED_HOSTS: REMOTE_PROXY_HOST, ...extraEnv,
  } })
  return { spec, agents }
}

/** What a boot has started, to be stopped by its shutdown or when it fails half-way. */
interface Started { children: DaemonChild[]; proxy: RemoteProxy | null }

async function stopAll({ children, proxy }: Started): Promise<void> {
  for (const c of children) await killTree(c.child, c.exited)
  if (proxy) await closeProxy(proxy)
}

export function multiDaemonBackend(options: MultiDaemonOptions = {}): MultiBackend {
  return {
    name: 'multi',
    async boot(env, electron) {
      const started: Started = { children: [], proxy: null }
      try {
        return await boot(env, electron, options, started)
      } catch (err) {
        await stopAll(started)
        throw err
      }
    },
  }
}

async function boot(env: TestEnv, electron: FakeElectron, options: MultiDaemonOptions, started: Started): Promise<BootedMultiBackend> {
  const { children } = started
  const remoteName = options.remoteName ?? 'host-1'
  const remoteId = `remote:${remoteName}`

  // --- This computer: the run's daemon, as daemonBackend() ---
  if (options.restrictTools?.length) {
    for (const f of readdirSync(env.agentsDir)) if (f.endsWith('.adf')) restrictTools(join(env.agentsDir, f), options.restrictTools)
  }
  const localSpec = await prepareDaemon(env, { userDataDir: env.userDataDir, outside: env.createIsolatedDirectory('daemon') })
  children.push(await startDaemon(localSpec))

  // --- The remote computer: its own root, port, mesh port, lease registry and fingerprint ---
  const remoteMesh = await freePort()
  env.allowPort(remoteMesh)
  const remoteEnv = { MESH_PORT: String(remoteMesh), ...(options.deviceToken ? { ADF_TEST_REMOTE_ACCESS_PROBES: '1' } : {}) }
  const { spec: remoteSpec, agents: remoteAgents } = await prepareRemote(env, 'remote', options.remoteFixtures ?? [{ name: 'agent-2' }], remoteEnv)
  if (options.restrictTools?.length) for (const a of Object.values(remoteAgents)) restrictTools(a.filePath, options.restrictTools)
  children.push(await startDaemon(remoteSpec))
  const { fingerprintOf } = (await import(/* @vite-ignore */ srcPath('main/daemon/remote-access/config.ts'))) as typeof import('../../../src/main/daemon/remote-access/config')
  /** The host's own management routes: this machine (loopback, no proxy headers), its master token and local proof. */
  const manage = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const { readLocalProof, LOCAL_PROOF_HEADER } = (await import(/* @vite-ignore */ srcPath('main/daemon/local-access.ts'))) as typeof import('../../../src/main/daemon/local-access')
    const proof = readLocalProof(remoteSpec.userDataDir, remoteSpec.port)
    if (!proof) throw new Error(`studio-daemon harness: no local proof of the remote daemon in ${remoteSpec.userDataDir}`)
    const res = await fetch(`${remoteSpec.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${remoteSpec.token}`, [LOCAL_PROOF_HEADER]: proof, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`studio-daemon harness: ${method} ${path} on the remote daemon answered ${res.status}: ${text}`)
    return (text ? JSON.parse(text) : null) as T
  }
  let device: { id: string; token: string } | null = null
  let fingerprint = fingerprintOf(randomBytes(16).toString('hex'))
  if (options.deviceToken) {
    const on = await manage<{ enabled: boolean; fingerprint: string | null; name: string }>('PUT', '/remote-access', { enabled: true, name: remoteName })
    const issued = await manage<{ device: { id: string }; token: string }>('POST', '/remote-access/devices', { label: 'Studio' })
    if (!on.enabled || !on.fingerprint || on.name !== remoteName) throw new Error(`studio-daemon harness: remote access did not turn on in the remote daemon: ${JSON.stringify(on)}`)
    fingerprint = on.fingerprint
    device = { id: issued.device.id, token: issued.token }
  }
  // Without remote access there, the proxy is the other computer: it issued Studio a device token of its own.
  const proxyIssued = device ? null : { token: `adfd_${'p'.repeat(10)}_${randomBytes(32).toString('base64url')}`, upstreamToken: remoteSpec.token }
  const savedToken = device?.token ?? proxyIssued!.token
  const proxy = started.proxy = await startRemoteProxy(remoteSpec.port, { hello: { name: remoteName, fingerprint }, issued: proxyIssued, forwardHello: !!options.deviceToken })
  env.allowPort(proxy.port)

  // --- Studio's saved connections: a folder of their own, the run's file secret store ---
  const studioRemotes = env.createIsolatedDirectory('studio-remotes')
  const remotesEnv: NodeJS.ProcessEnv = { ...process.env, ADF_DAEMON_SETTINGS: join(studioRemotes, 'adf-settings.json'), ADF_KEYCHAIN: '0', ADF_SECRET_STORE: 'file' }
  delete remotesEnv.ADF_TEST_KEYCHAIN_FILE

  const resources = createRunResources()
  const closedAgentWindows: Array<{ id: number; keep: boolean }> = []
  const connectedRuntimes: string[] = []
  const droppedTagged: Array<{ channel: string; runtimeId: string }> = []
  const studio = await loadStudio(electron, resources)
  const connections = await studio.load<ConnectionsModule>('main/backend/connections.ts')
  const runtimeTag = await studio.load<typeof import('../../../src/shared/runtime-tag')>('shared/runtime-tag.ts')
  const backendConfig = await studio.load<typeof import('../../../src/main/backend/backend-config')>('main/backend/backend-config.ts')
  const saveConnection = () => connections.saveConnection(remotesEnv, { url: `http://127.0.0.1:${proxy.port}`, token: savedToken, fingerprint, hostName: remoteName, deviceId: device?.id ?? 'device-1', label: 'Studio' }, { confirmFile: async () => true })
  if (options.savedAtBoot !== false) await saveConnection()
  const base = studioOptions(electron, localSpec)
  const handle = studio.daemonMode.registerDaemonModeHandlers({
    ...base,
    mode: 'local',
    userDataDir: env.userDataDir,
    ...(options.keepDaemonRunning ? { keepDaemonRunning: true } : {}),
    connect: connectorTo(localSpec, () => children[0].child.pid),
    hooks: {
      ...base.hooks,
      closeAgentWindow: (id, keep) => { closedAgentWindows.push({ id, keep }) },
      runtimeConnected: (id) => { connectedRuntimes.push(id) },
    },
    // The runtime set of main/index.ts: each saved connection through the real remote connector.
    runtimeSet: {
      connectorFor: (name: string) => studio.remoteConnector.remoteDaemonConnector(
        { ...backendConfig.defaultBackendConfig(), mode: 'remote', remote: { url: null, token: null, allowInsecureHttp: false, name } },
        tokenCodec,
        { env: remotesEnv, retry: { initialMs: 100, maxMs: 400 } }),
    },
  })
  if (options.thisComputerOnly) {
    electron.onPush((record) => {
      if (!runtimeTag.isRuntimeTag(record.args[0])) return
      // Counted before it goes: the test checks what was left out.
      droppedTagged.push({ channel: record.channel, runtimeId: record.args[0].$runtime })
      const i = electron.pushes.lastIndexOf(record)
      if (i >= 0) electron.pushes.splice(i, 1)
    })
  }
  const cache: import('../../../src/main/backend/connections').SavedConnectionsCache = new connections.SavedConnectionsCache(remotesEnv, () => handle.runtimes.sync(cache.get()))
  electron.openWindow()
  if (!(await handle.ready)) throw new Error('studio-daemon harness: Studio daemon mode could not connect to the local daemon child')
  await waitForClientSession(localSpec)
  await cache.refresh()
  cache.watch()
  if (options.savedAtBoot !== false) {
    const rt = handle.runtimes.get(remoteId)
    if (!rt || !(await rt.ready)) throw new Error(`studio-daemon harness: ${remoteId} did not connect`)
    await waitForClientSession(remoteSpec)
  }

  let nextWindowId = 1000
  let leaks: string[] = []
  return {
    handle,
    tokens: { 'the daemon token': localSpec.token, 'the remote daemon token': remoteSpec.token, 'the device token': savedToken },
    sent: proxy.sent,
    electron,
    remoteId,
    remoteName,
    remoteAgents,
    proxy,
    remotesEnv,
    closedAgentWindows,
    connectedRuntimes,
    droppedTagged,
    stopRemote(how) {
      proxy[how] = true
      proxy.server.closeAllConnections()
    },
    async saveRemote() {
      await saveConnection()
      await cache.refresh()
    },
    device,
    async revokeDevice() {
      if (!device) throw new Error('studio-daemon harness: revokeDevice needs deviceToken')
      await manage('DELETE', `/remote-access/devices/${encodeURIComponent(device.id)}`)
    },
    async forgetRemote() {
      await connections.forgetConnection(remotesEnv, remoteName)
      await cache.refresh()
    },
    async killRemote() {
      for (const c of children.slice(1)) await killTree(c.child, c.exited)
    },
    async replaceRemoteWithImpostor() {
      for (const c of children.slice(1)) await killTree(c.child, c.exited)
      const { spec } = await prepareRemote(env, 'impostor', [], remoteEnv)
      children.push(await startDaemon(spec))
      proxy.hello = { name: remoteName, fingerprint: fingerprintOf(randomBytes(16).toString('hex')) }
      // Another computer holds no record of Studio's token.
      proxy.issued = null
      proxy.upstream = spec.port
    },
    openAgentWindow(runtimeId = remoteId) {
      const win: FakeAgentWindow = { id: nextWindowId++, pushes: [] }
      handle.windows.open({ id: win.id, send: (channel, ...args) => { win.pushes.push({ channel, args }) }, focused: () => false }, runtimeId)
      return win
    },
    async shutdown() {
      try {
        await handle.shutdown()
        await studio.leases.resetProcessAgentLeases()
      } finally {
        cache.dispose()
        await stopAll(started)
      }
      leaks = [...await releaseRunResources(resources), ...proofLeaks(proxy)]
      for (const c of children) if (c.exited() === null) leaks.push(`daemon child pid ${c.child.pid} still running after taskkill`)
      keepLog(localSpec, String(children[0].child.pid))
      keepLog(remoteSpec, `remote-${children[1].child.pid}`)
    },
    leaks: () => leaks,
    async usageOnDisk() {
      await daemonSettled(env, localSpec, localSpec.url)
      await handle.clientSettings.flush()
    },
  }
}
