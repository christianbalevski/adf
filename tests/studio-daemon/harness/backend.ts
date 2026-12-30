import { resolve } from 'node:path'
import { vi } from 'vitest'
import type { TestEnv } from './env'
import type { FakeElectron } from './electron-fake'
import { createComputeLog, createFakePodmanServiceClass } from './fake-compute'

/**
 * A backend is whatever registers Studio main's IPC handlers into the fake
 * `ipcMain`. The scenario runner talks only to the fake (`handlers`,
 * `pushes`), so one scenario definition runs against any backend.
 *
 * The one backend is daemon mode (daemon-backend.ts): it starts a daemon on
 * port 0 against the same `env`, then registers `registerDaemonModeHandlers`
 * into the same fake.
 *
 * Module stubs do not cross a process boundary. A child-process daemon
 * MUST be started with `-r fence.cjs` and a product-level fake compute
 * seam (see README.md); the real PodmanService stops the owner's containers
 * on shutdown.
 */
export interface Backend {
  readonly name: string
  boot(env: TestEnv, electron: FakeElectron): Promise<BootedBackend>
}

export interface BootedBackend {
  /**
   * Stop agents and release every resource the backend holds, the way the
   * app does on quit. The window is still open: teardown pushes are recorded.
   */
  shutdown(): Promise<void>
  /** Resources still open after shutdown that should not be. Non-empty fails the run. */
  leaks(): string[]
  /**
   * Resolves once every token usage the backend recorded is in
   * token-usage.json (its debounced flush ran; usage-flush.ts) and Studio's
   * own settings writes have finished: one in flight has its temp file beside
   * studio-client-settings.json. The state dump waits for it.
   */
  usageOnDisk(): Promise<void>
  /** Set when Studio is on a daemon of another computer: its `host:port`, as Studio names it. */
  readonly remoteAddress?: string
  /** The tokens of its daemons, by name: none may reach the window, a log or an agent (rules.ts). */
  readonly tokens?: Readonly<Record<string, string>>
  /** What its proxy forwarded to the remote daemon: path, headers and body of each request. */
  readonly sent?: readonly unknown[]
}

/** A backend whose booted form the scenario can reach, to kill or cut what it runs on. */
export function capture<B extends BootedBackend>(inner: { name: string; boot(env: TestEnv, electron: FakeElectron): Promise<B> }): { backend: Backend; booted(): B } {
  let booted: B | null = null
  return {
    backend: { name: inner.name, boot: async (env, electron) => (booted = await inner.boot(env, electron)) },
    booted: () => {
      if (!booted) throw new Error('studio-daemon harness: the backend has not booted')
      return booted
    },
  }
}

/** Wait until `check` holds (polling). */
export async function until(check: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`studio-daemon harness: timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

const REPO = resolve(__dirname, '../../..')
export const srcPath = (p: string): string => resolve(REPO, 'src', p).replace(/\\/g, '/')

/**
 * Module stubs for environment the studio-daemon harness must not reach. Each one
 * replaces a probe of the developer's machine or the network with the answer
 * a clean machine gives.
 */
export function installEnvironmentStubs(electron: FakeElectron, resources: RunResources): void {
  vi.doMock('electron', () => electron.module)

  // File watchers are tracked so shutdown can check they were closed (see
  // releaseRunResources).
  vi.doMock('chokidar', async (importOriginal) => {
    const actual = await importOriginal<typeof import('chokidar')>()
    const watch = ((...args: Parameters<typeof actual.watch>) => {
      const watcher = actual.watch(...args)
      const close = watcher.close.bind(watcher)
      const entry: TrackedWatcher = { paths: ([] as unknown[]).concat(args[0]).map(String), closed: false, close }
      watcher.close = () => { entry.closed = true; return close() }
      resources.watchers.push(entry)
      return watcher
    }) as typeof actual.watch
    return { ...actual, watch, default: { ...actual, watch } }
  })

  // Never the real PodmanService: its shutdown stops every running adf-*
  // container on the machine, the owner's included. See fake-compute.ts.
  vi.doMock(srcPath('main/services/podman.service.ts'), async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../src/main/services/podman.service')>()
    return { ...actual, PodmanService: createFakePodmanServiceClass(createComputeLog()) }
  })
  // The second fence (no podman/wsl spawn at all) is fence.cjs, installed by the env.

  // No Podman on the harness machine, for code that probes without the
  // service: the real probe spawns `podman`/`wsl`.
  vi.doMock(srcPath('main/services/podman-bootstrap.ts'), async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../src/main/services/podman-bootstrap')>()
    return {
      ...actual,
      checkPodmanAvailability: async () => ({
        available: false,
        machineRequired: process.platform === 'darwin' || process.platform === 'win32',
        platform: process.platform,
        installMethods: [],
        prerequisites: [],
        error: 'Podman not found on this system.',
      }),
    }
  })

  // The sandbox standard library is "already installed": the real service
  // runs `npm install` against the registry on first boot of a user-data dir.
  vi.doMock(srcPath('main/services/sandbox-stdlib.service.ts'), async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../src/main/services/sandbox-stdlib.service')>()
    class PreinstalledSandboxStdlibService extends actual.SandboxStdlibService {
      override async ensureInstalled(onProgress?: (message: string) => void): Promise<void> {
        onProgress?.('Standard library up to date')
        ;(this as unknown as { ready: boolean }).ready = true
      }
    }
    return { ...actual, SandboxStdlibService: PreinstalledSandboxStdlibService }
  })
}

interface TrackedWatcher {
  paths: string[]
  closed: boolean
  close(): Promise<void>
}

/** Resources a backend opens that the harness checks at shutdown. */
export interface RunResources {
  watchers: TrackedWatcher[]
}

export function createRunResources(): RunResources {
  return { watchers: [] }
}

/**
 * After the backend's own shutdown: report every file watcher still open as
 * a leak.
 */
export async function releaseRunResources(resources: RunResources): Promise<string[]> {
  const leaks: string[] = []
  for (const w of resources.watchers) {
    if (w.closed) continue
    leaks.push(`file watcher still open after shutdown: ${w.paths.join(', ')}`)
  }
  // Close every open one, so the run root can be deleted; leaks stay reported.
  await Promise.all(resources.watchers.filter((w) => !w.closed).map((w) => { w.closed = true; return w.close().catch(() => {}) }))
  return leaks
}
