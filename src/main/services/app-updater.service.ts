/**
 * In-app updates via electron-updater, fed by the GitHub Releases that
 * `npm run release` already publishes (latest*.yml + blockmaps).
 *
 * Deliberately not "auto": it checks on its own (hourly, and on demand from
 * Settings → About) but nothing is downloaded until the user clicks the
 * status-bar badge or the About button. Once a download completes the app restarts into the new
 * version on its own — that's the one click the user gave us.
 *
 * Platform notes:
 * - macOS: Squirrel.Mac installs from the `zip` target and only accepts an
 *   app whose signature matches the running one, so this works because
 *   releases are Developer ID-signed (see RELEASING.md).
 * - Windows: the NSIS installer runs silently and relaunches the app.
 * - Linux: AppImage swaps itself in place; the .deb path runs `dpkg -i`
 *   behind a pkexec password prompt.
 *
 * Unpackaged (`npm run dev`) builds never contact GitHub: electron-updater
 * refuses to check outside a packed app, and we don't even register. Packaged
 * builds skip every scheduled check while the `updateChecksEnabled` setting
 * is false.
 */
import { app } from 'electron'
// Studio-scope channels refuse a runtime tag (docs/design/multi-runtime.md §4.2).
import { ipcMain } from '../backend/studio-ipc'
import type { AppUpdater, ProgressInfo, UpdateInfo } from 'electron-updater'
import { IPC } from '../../shared/constants/ipc-channels'
import type { AppUpdateCheckResult, AppUpdateState } from '../../shared/types/ipc.types'
import { lazyRequire } from '../utils/lazy-require'

/**
 * electron-updater sends `x-user-staging-id` on every check: by default a
 * random UUID it persists in userData/.updaterId — a stable per-install
 * identifier handed to GitHub. Every install sends this same constant instead
 * (a valid UUID, so staged-rollout math still parses; releases are not staged).
 */
const SHARED_STAGING_ID = '00000000-0000-5000-8000-000000000000'
const FIRST_CHECK_DELAY_MS = 15_000
const CHECK_INTERVAL_MS = 60 * 60 * 1000
/** Lets the badge show "Restarting…" before the shutdown overlay takes over. */
const INSTALL_GRACE_MS = 1_500

export interface AppUpdaterHooks {
  /**
   * Owner opt-out for the background check (Settings → General → Privacy).
   * False means the scheduled checks never contact GitHub.
   */
  isCheckEnabled: () => boolean
  /** Push a state transition to the renderer (no-op if the window is gone). */
  send: (state: AppUpdateState) => void
  /**
   * Run the normal shutdown teardown (children, containers, workspace) and
   * arrange for the next `app.quit()` to proceed unhindered. Called once,
   * right before electron-updater's quitAndInstall.
   * False: the owner keeps Studio open; the update stays ready.
   */
  prepareQuitForUpdate: () => Promise<boolean | void>
}

// electron-updater is slow to load; nothing needs it before the first check, 15 s after launch.
const electronUpdater = lazyRequire<typeof import('electron-updater')>('electron-updater')
let updater: AppUpdater | null = null

let state: AppUpdateState = { status: 'idle' }
let hooks: AppUpdaterHooks | null = null
let installTimer: NodeJS.Timeout | null = null
/** Whether the user asked for the current download; guards the auto-install. */
let userInitiated = false

function setState(next: AppUpdateState): void {
  state = next
  hooks?.send(next)
}

export function getAppUpdateState(): AppUpdateState {
  return state
}

function versionOf(): string | undefined {
  return 'version' in state ? state.version : undefined
}

async function checkQuietly(): Promise<void> {
  // A failed check (offline, GitHub hiccup, rate limit) is not the user's
  // problem: log it and stay idle. Only download failures surface as errors.
  if (state.status !== 'idle' && state.status !== 'error') return
  if (hooks && !hooks.isCheckEnabled()) return
  try {
    await autoUpdater().checkForUpdates()
  } catch (err) {
    console.warn('[Updater] Check failed:', err instanceof Error ? err.message : err)
  }
}

/** Two clicks in a row share one request. */
let manualCheck: Promise<AppUpdateCheckResult> | null = null

/**
 * The check behind Settings → About. Same request as the background check,
 * but it reports what it found, failures included. It never downloads: an
 * available update still waits for the user to ask for it.
 */
function checkNow(): Promise<AppUpdateCheckResult> {
  if (!app.isPackaged) return Promise.resolve({ outcome: 'unsupported' })
  if (state.status === 'downloading' || state.status === 'ready' || state.status === 'installing') {
    return Promise.resolve({ outcome: 'in-progress', version: state.version })
  }
  manualCheck ??= (async (): Promise<AppUpdateCheckResult> => {
    try {
      await autoUpdater().checkForUpdates()
      // The update-available / update-not-available handlers have already
      // moved `state` by the time the check resolves.
      return state.status === 'available'
        ? { outcome: 'available', version: state.version }
        : { outcome: 'up-to-date', version: app.getVersion() }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.warn('[Updater] Manual check failed:', message)
      return { outcome: 'failed', message }
    } finally {
      manualCheck = null
    }
  })()
  return manualCheck
}

async function download(): Promise<void> {
  const version = versionOf()
  if (state.status !== 'available' && state.status !== 'error') return
  if (!version) return
  userInitiated = true
  setState({ status: 'downloading', version, percent: 0 })
  try {
    await autoUpdater().downloadUpdate()
  } catch (err) {
    // The 'error' event already moved us to the error state; this catch
    // just keeps the rejected promise from reaching the IPC caller as noise.
    console.error('[Updater] Download failed:', err instanceof Error ? err.message : err)
  }
}

async function install(): Promise<void> {
  if (state.status !== 'ready' || !hooks) return
  const { version } = state
  setState({ status: 'installing', version })
  if (await hooks.prepareQuitForUpdate() === false) { setState({ status: 'ready', version }); return }
  // (isSilent, isForceRunAfter): silent NSIS install, relaunch afterwards.
  // Ignored on macOS where Squirrel always relaunches.
  autoUpdater().quitAndInstall(true, true)
}

function scheduleInstall(): void {
  if (installTimer) return
  installTimer = setTimeout(() => {
    installTimer = null
    void install()
  }, INSTALL_GRACE_MS)
}

/** electron-updater, loaded and set up on first use (packaged builds only). */
function autoUpdater(): AppUpdater {
  if (updater) return updater
  updater = electronUpdater().autoUpdater

  // Test hook: an isolated instance (ADF_INSTANCE=N, see index.ts) may be
  // pointed at a local generic feed so the download → restart path can be
  // exercised against a throwaway build instead of a published release.
  // Ignored for the real single-instance app. Recipe in RELEASING.md.
  const feedOverride = process.env.ADF_INSTANCE ? process.env.ADF_UPDATE_FEED_URL : undefined
  if (feedOverride) {
    console.log(`[Updater] Using test feed ${feedOverride}`)
    updater.setFeedURL({ provider: 'generic', url: feedOverride })
  }

  ;(updater as unknown as { stagingUserIdPromise: { value: Promise<string> } }).stagingUserIdPromise =
    { value: Promise.resolve(SHARED_STAGING_ID) }
  updater.autoDownload = false
  updater.autoInstallOnAppQuit = false
  updater.allowPrerelease = false
  updater.logger = {
    info: (m: unknown) => console.log('[Updater]', m),
    warn: (m: unknown) => console.warn('[Updater]', m),
    error: (m: unknown) => console.error('[Updater]', m),
    debug: () => {}
  }

  updater.on('update-available', (info: UpdateInfo) => {
    if (state.status === 'idle' || state.status === 'error') {
      const notes = releaseNotesText(info.releaseNotes)
      setState({ status: 'available', version: info.version, ...(notes ? { notes } : {}) })
    }
  })
  updater.on('update-not-available', () => {
    if (state.status === 'available') setState({ status: 'idle' })
  })
  updater.on('download-progress', (p: ProgressInfo) => {
    const version = versionOf()
    if (state.status === 'downloading' && version) {
      setState({ status: 'downloading', version, percent: Math.floor(p.percent) })
    }
  })
  updater.on('update-downloaded', (info: UpdateInfo) => {
    setState({ status: 'ready', version: info.version })
    if (userInitiated) scheduleInstall()
  })
  updater.on('error', (err: Error) => {
    // Errors during a background check are logged by checkQuietly; only a
    // user-visible phase (download/install) turns the badge red.
    if (state.status === 'downloading' || state.status === 'installing') {
      setState({ status: 'error', message: err.message, version: versionOf() })
    }
  })
  return updater
}

export function initAppUpdater(h: AppUpdaterHooks): void {
  hooks = h

  ipcMain.handle(IPC.APP_UPDATE_GET_STATE, () => state)
  ipcMain.handle(IPC.APP_UPDATE_CHECK, () => checkNow())
  ipcMain.handle(IPC.APP_UPDATE_DOWNLOAD, () => download())
  ipcMain.handle(IPC.APP_UPDATE_INSTALL, () => install())

  if (!app.isPackaged) {
    console.log('[Updater] Unpackaged build — update checks disabled')
    return
  }

  setTimeout(() => void checkQuietly(), FIRST_CHECK_DELAY_MS).unref()
  setInterval(() => void checkQuietly(), CHECK_INTERVAL_MS).unref()
}

/** The feed's release notes as one string: a string as is, per-version notes joined, newest first. */
function releaseNotesText(notes: UpdateInfo['releaseNotes']): string | undefined {
  if (!notes) return undefined
  if (typeof notes === 'string') return notes
  return notes.map((n) => n.note ?? '').filter(Boolean).join('\n\n') || undefined
}
