import { app, dialog, shell, type BrowserWindow, type MessageBoxOptions, type MessageBoxReturnValue } from 'electron'
import { promises as fsp } from 'node:fs'
import { join } from 'node:path'
import type { BackendDefaultSwitch } from '../../shared/types/backend.types'
import { guideUrl } from '../../shared/constants/docs-links'
import { writeJsonAtomicAsync } from '../utils/atomic-json'
import { BootDialogDismissedError } from '../utils/boot-window'
import { showWindowlessMessageBox } from '../utils/windowless-dialog'
import { CLIENT_API_VERSION, type DaemonVersionInfo } from '../daemon/routes/meta-routes'
import { persistBackendConfig, type BootBackend } from './backend-config'
import { DaemonProcessController, decideAttach, type DaemonDetection } from './daemon-process'
import type { HandoverItemResult, HandoverReport } from './handover'
import { showHandoverSummary } from './boot-handover'

/**
 * The first launch on the ADF daemon of an install whose agents ran inside
 * Studio (0.7.x, or 0.8.x with `mode: embedded`), and the boot cases where
 * Studio cannot simply use the daemon.
 *
 * Before the handover (guardBoot):
 * - A `studio-backend.json` that exists but cannot be used (unreadable,
 *   corrupt, an unknown mode): Studio uses the defaults, writes the file again
 *   where it can, and says so over the main window.
 * - A first launch with a daemon on the port of an older client API (a 0.7.x
 *   `adf` from npm), or one Studio cannot identify: that daemon uses the same
 *   settings and could refresh a token while Studio moves it. Studio asks
 *   before anything moves. Until the handover ran, studio-backend.json says
 *   it is pending (BootBackend.handoverPending), so the next launch asks too.
 *
 * After the handover (settleDefaultBackend): write the file, and keep the
 * notice in `studio-default-switch.pending.json` until it has been shown.
 *
 * Once the main window is ready (showBootNotices): the guard's dialog; the
 * notice, once the daemon connected (or what happened when it did not),
 * after which `studio-default-switch.json` records it as shown; else the
 * handover summary. Every dialog is parented to a visible window.
 */

/** Written once the first-launch notice was shown; Settings → Connections shows what moved. */
export const DEFAULT_SWITCH_FILE = 'studio-default-switch.json'
/** The first-launch notice not shown yet (Studio quit or crashed before): shown at the next launch. */
export const PENDING_NOTICE_FILE = 'studio-default-switch.pending.json'
/** The guide section the notice links to. */
export const UPGRADE_GUIDE_URL = guideUrl('studio-backend', 'upgrading-from-07x')

const SETTINGS_FILE = 'adf-settings.json'

type Log = (line: string) => void
const defaultLog: Log = (line) => console.log(line)

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse((await fsp.readFile(path, 'utf-8')).replace(/^\uFEFF/, '')) as unknown
  } catch {
    return null
  }
}

// --- before the handover ------------------------------------------------------------

/** A dialog for the main window once it is ready. */
export interface GuardNotice { type: 'warning' | 'info'; title: string; message: string; detail: string }

export interface BootGuard {
  /** Run no handover this launch: it stays pending in studio-backend.json, and the next launch checks again. */
  skipHandover: boolean
  /** The user chose to quit, or closed Studio while the question was open. */
  quit: boolean
  /** Shown over the main window once it is ready. */
  notice: GuardNotice | null
}

export interface BootGuardDeps {
  /** §8.2 step 1 on Studio's settings (default: DaemonProcessController.detect). */
  detectDaemon?: () => Promise<DaemonDetection>
  /** Stop the old daemon and wait for it to exit (default: DaemonProcessController.stopRunning). */
  stopDaemon?: (info: DaemonVersionInfo) => Promise<void>
  /** A dialog before the main window exists (default: the boot window, utils/windowless-dialog.ts). */
  ask?: (waitingOn: string, options: MessageBoxOptions) => Promise<Pick<MessageBoxReturnValue, 'response'>>
  log?: Log
}

/** A `studio-backend.json` that could not be used: what Studio did about it. */
function fileProblemNotice(boot: BootBackend, rewritten: boolean): GuardNotice {
  return {
    type: 'warning',
    title: 'Connection settings',
    message: 'Studio could not use its connection settings file.',
    detail: rewritten
      ? `${boot.configPath}: ${boot.fileProblem}.\n\nStudio wrote a new file with the defaults. Check Settings → Connections.`
      : `${boot.configPath}: ${boot.fileProblem}.\n\n${boot.writeBlocked ?? 'Studio could not write a new file either.'} Until then Studio uses the defaults, and changes in Settings → Connections are not saved.`,
  }
}

/** The question about a daemon that must stop before anything moves (pure, for tests). `failure`: why the last attempt to stop it failed. */
export function oldDaemonOptions(problem: string, detection: DaemonDetection, failure: string | null): MessageBoxOptions {
  const why = 'Studio moves its settings and sign-ins into its own ADF daemon now, and that is only safe once the running one has stopped.'
  const base = { type: 'warning' as const, title: 'ADF daemon', message: problem, noLink: true }
  if (detection.state === 'running') {
    return {
      ...base,
      detail: [
        ...(failure ? [`It could not be stopped: ${failure}`] : []),
        `${why} Stopping it (pid ${detection.info.pid}) stops its agents; those set to start automatically start again in Studio's daemon.`,
        ...(detection.info.startedBy === 'studio' ? [] : ['Studio\'s daemon stops when Studio quits, unless you turn on "Keep running after Studio quits" in Settings → Connections.']),
        'Update the CLI too: npm i -g @agentdocumentformat/cli@latest',
      ].join('\n\n'),
      buttons: ['Stop It and Continue', 'Quit Studio'],
      defaultId: 0,
      cancelId: 1,
    }
  }
  return {
    ...base,
    detail: `${why} Stop it with adf daemon stop, then choose Check Again.\n\nOpen Without a Daemon opens Studio with no agents on this computer. Nothing moves: that session shows default preferences, and Studio asks again at the next start.`,
    buttons: ['Check Again', 'Open Without a Daemon', 'Quit Studio'],
    defaultId: 0,
    cancelId: 2,
  }
}

/** A daemon on the port that a first launch must not hand over to: why, or null. */
export function oldDaemonProblem(detection: DaemonDetection, settingsPath: string, port: number): string | null {
  if (detection.state === 'unidentified') {
    return `An ADF daemon that Studio cannot identify is running on port ${port} (${detection.message}). If it is an older ADF daemon started by the npm CLI, it uses the same settings.`
  }
  if (detection.state !== 'running') return null
  const decision = decideAttach(detection.info, { settingsPath })
  if (decision.kind !== 'version-mismatch' || detection.info.clientApiVersion >= CLIENT_API_VERSION) return null
  const by = detection.info.startedBy === 'cli' ? 'started by the npm CLI' : detection.info.startedBy === 'service' ? 'started by a service manager' : 'started by ADF Studio'
  return `An older ADF daemon (adf ${detection.info.version}, ${by}) is running and uses the same settings.`
}

/** Before the boot handover. May rewrite an unusable studio-backend.json. Logged; never throws. */
export async function guardBoot(boot: BootBackend, userDataDir: string, deps: BootGuardDeps = {}): Promise<BootGuard> {
  const log = deps.log ?? defaultLog
  const ask = deps.ask ?? showWindowlessMessageBox
  let notice: GuardNotice | null = null
  // An unusable file may have said embedded, so its launch checks as a first one does.
  const first = boot.source === 'default' || !!boot.wasEmbedded || !!boot.fileProblem || !!boot.handoverPending
  boot.handoverPending = first
  if (boot.fileProblem) notice = fileProblemNotice(boot, await persistBackendConfig(boot, `it could not be used: ${boot.fileProblem}`, { log, warn: log }))
  if (!first) return { skipHandover: false, quit: false, notice }
  try {
    const settingsPath = join(userDataDir, SETTINGS_FILE)
    const controller = new DaemonProcessController({ settingsPath, userDataDir, daemonEntry: '', execPath: process.execPath }, { log })
    let failure: string | null = null
    for (;;) {
      const detection = await (deps.detectDaemon ?? (() => controller.detect()))()
      const problem = oldDaemonProblem(detection, settingsPath, controller.port)
      if (!problem) return { skipHandover: false, quit: false, notice }
      log(`[Backend] First launch on the ADF daemon, but ${problem} Asking before anything moves`)
      const { response } = await ask(problem, oldDaemonOptions(problem, detection, failure))
      if (detection.state === 'running') {
        if (response !== 0) return { skipHandover: true, quit: true, notice }
        failure = await (deps.stopDaemon ?? ((info) => controller.stopRunning(info)))(detection.info).then(() => null, errorText)
        if (failure) log(`[Backend] The old ADF daemon could not be stopped: ${failure}`)
      } else if (response !== 0) {
        log(response === 1 ? '[Backend] The user opens Studio without a daemon: nothing moves this launch' : '[Backend] The user quits Studio: nothing moved')
        return { skipHandover: true, quit: response !== 1, notice }
      }
    }
  } catch (err) {
    if (err instanceof BootDialogDismissedError) {
      log(`[Backend] The question about the old ADF daemon was dismissed (${err.message}): nothing moved`)
      return { skipHandover: true, quit: true, notice }
    }
    log(`[Backend] The check for an old ADF daemon failed (${errorText(err)}): nothing moves this launch`)
    return {
      skipHandover: true,
      quit: false,
      notice: notice ?? {
        type: 'warning',
        title: 'ADF daemon',
        message: 'Studio could not check for an older ADF daemon.',
        detail: `${errorText(err)}\n\nStudio's settings and sign-ins were not moved to its daemon. Studio tries again at the next start.`,
      },
    }
  }
}

// --- after the handover --------------------------------------------------------------

let quitTracked = false
let quitSeen = false

/**
 * Note when Studio starts to quit or restart (Quit Studio after a version
 * mismatch, which can come before the main window is ready): the
 * first-launch notice then waits for a launch that stays. Called from
 * settleDefaultBackend, early in boot.
 */
function trackQuit(): void {
  if (quitTracked) return
  quitTracked = true
  try {
    app.once('before-quit', () => { quitSeen = true })
  } catch { /* no app (tests without it): never quitting */ }
}

/** The first-launch notice: what the handover did. */
export interface FirstLaunchNotice {
  record: BackendDefaultSwitch
  /** Items left with Studio on purpose (no keychain the daemon can read), with their reason. */
  kept: Array<Pick<HandoverItemResult, 'label' | 'detail'>>
  /** Studio had a runtime identity the daemon could not adopt (design K12). */
  identityNotShared: boolean
  /** The runtime key went into the keychain: macOS asks once whether the daemon may read it. */
  keychainWritten: boolean
  /** studio-backend.json said `embedded`: the user had chosen Inside Studio, which is gone. */
  embeddedRemoved: boolean
}

function parseRecord(raw: unknown): BackendDefaultSwitch | null {
  const r = raw as Partial<BackendDefaultSwitch> | null
  if (!r || typeof r.at !== 'string' || !Array.isArray(r.moved) || !Array.isArray(r.notDone)) return null
  return { at: r.at, version: typeof r.version === 'string' ? r.version : '', moved: r.moved.filter((m) => typeof m === 'string'), notDone: r.notDone.filter((m) => typeof m === 'string') }
}

function parsePending(raw: unknown): FirstLaunchNotice | null {
  const r = raw as Partial<FirstLaunchNotice> | null
  const record = parseRecord(r?.record)
  if (!r || !record) return null
  return {
    record,
    kept: Array.isArray(r.kept) ? r.kept.filter((k) => k && typeof k.label === 'string' && typeof k.detail === 'string') : [],
    identityNotShared: r.identityNotShared === true,
    keychainWritten: r.keychainWritten === true,
    embeddedRemoved: r.embeddedRemoved === true,
  }
}

/**
 * The notice from this launch's handover, merged into one still pending from
 * an earlier launch: moved is the union, and what is not done is this
 * launch's (the current state; an earlier failure that this launch fixed is
 * gone). Exported for tests.
 */
export function mergeNotice(pending: FirstLaunchNotice | null, report: HandoverReport | null, settings: Record<string, unknown> | null, version: string, embeddedRemoved = false): FirstLaunchNotice {
  const items = report?.items ?? []
  const moved = items.filter((i) => i.outcome === 'moved' || i.outcome === 'written').map((i) => i.label)
  const notDone = items.filter((i) => i.outcome === 'failed' || i.pending || i.unreadable).map((i) => `${i.label}: ${i.detail}`)
  if (!report) notDone.push('The handover could not run; Studio retries at the next start. Details are in the main log.')
  const kept = items.filter((i) => i.outcome === 'kept' && !i.pending && (i.id === 'runtime-identity' || i.id === 'mcp-oauth' || i.id === 'owner-phrase')).map((i) => ({ label: i.label, detail: i.detail }))
  return {
    record: { at: pending?.record.at ?? new Date().toISOString(), version, moved: [...new Set([...(pending?.record.moved ?? []), ...moved])], notDone },
    kept: pending && pending.kept.length > 0 ? pending.kept : kept,
    identityNotShared: (pending?.identityNotShared ?? false) || (typeof settings?.runtimeDid === 'string' && items.some((i) => i.id === 'runtime-identity' && i.outcome === 'kept')),
    keychainWritten: (pending?.keychainWritten ?? false) || items.some((i) => i.id === 'runtime-identity' && i.outcome === 'written'),
    embeddedRemoved: (pending?.embeddedRemoved ?? false) || embeddedRemoved,
  }
}

/**
 * After the boot handover, before the daemon starts. While the handover was
 * pending (guardBoot): write studio-backend.json without that and, on an
 * install whose agents ran inside Studio, keep the notice in
 * PENDING_NOTICE_FILE. On a later launch a notice still pending is returned
 * again, merged with that launch's handover (mergeNotice), so it stands in
 * for that launch's summary. Without a report (the handover threw) it stays
 * pending, so the next launch checks for an old daemon again. Sets `boot.defaultSwitch` for Settings →
 * Connections. Null on a fresh install and when there is nothing to show.
 * Never throws.
 */
export async function settleDefaultBackend(
  boot: BootBackend,
  userDataDir: string,
  report: HandoverReport | null,
  opts: { version: string; log?: Log },
): Promise<FirstLaunchNotice | null> {
  trackQuit()
  const log = opts.log ?? defaultLog
  const shownFile = await readJson(join(userDataDir, DEFAULT_SWITCH_FILE))
  const shown = parseRecord(shownFile)
  let pending = parsePending(await readJson(join(userDataDir, PENDING_NOTICE_FILE)))
  boot.defaultSwitch = (pending?.embeddedRemoved ? pending.record : shown ?? pending?.record) ?? null
  // The handover ran: the file no longer says it is pending. One that threw (no report) is still to be done.
  const wasPending = !!boot.handoverPending
  boot.handoverPending = wasPending && !report
  let written = false
  if (wasPending || boot.wasEmbedded || (boot.source === 'default' && !shown)) {
    written = await persistBackendConfig(boot, boot.wasEmbedded ? 'it said embedded' : boot.source === 'default' ? 'first launch' : report ? 'the handover ran' : 'the handover could not run', { log, warn: log })
  }
  // A file that still says embedded (it cannot be written, or the handover is still pending) repeats no notice.
  const embeddedNews = !!boot.wasEmbedded && ((written && !boot.handoverPending) || (shownFile as { embeddedRemoved?: unknown } | null)?.embeddedRemoved !== true)
  // A file that could not be used is a first launch only if the handover moved something.
  const firstLaunch = !shown && (boot.source === 'default' || (wasPending && (!boot.fileProblem || !!report?.changed)))
  if (embeddedNews || firstLaunch) {
    const settings = await readJson(join(userDataDir, SETTINGS_FILE)) as Record<string, unknown> | null
    // An upgrade has Studio's settings file; a fresh install has nothing to move and gets no dialog.
    if (!boot.wasEmbedded && !settings && !report?.changed) {
      log('[Backend] First launch of this install; nothing to move')
      return pending
    }
    // A pending notice from a launch that quit before showing it keeps what that launch moved.
    pending = await savePending(userDataDir, mergeNotice(pending, report, settings, opts.version, boot.wasEmbedded), log)
    boot.defaultSwitch = pending.record
    log(`[Backend] This install's agents now run in the ADF daemon: moved ${pending.record.moved.join(', ') || 'nothing'}${pending.record.notDone.length ? `; not done: ${pending.record.notDone.length} item(s)` : ''}; the notice is shown once the daemon connected`)
    return pending
  }
  // A notice an earlier launch could not show: again, with this launch's handover merged in.
  if (!pending || (shown && !pending.embeddedRemoved)) return null
  const settings = await readJson(join(userDataDir, SETTINGS_FILE)) as Record<string, unknown> | null
  pending = await savePending(userDataDir, mergeNotice(pending, report, settings, opts.version), log)
  boot.defaultSwitch = pending.record
  log(`[Backend] The first-launch notice of an earlier launch is still to be shown; this launch's handover is merged into it (not done now: ${pending.record.notDone.length} item(s))`)
  return pending
}

async function savePending(userDataDir: string, notice: FirstLaunchNotice, log: Log): Promise<FirstLaunchNotice> {
  try {
    await writeJsonAtomicAsync(join(userDataDir, PENDING_NOTICE_FILE), { v: 1, ...notice })
  } catch (err) {
    log(`[Backend] Could not write ${PENDING_NOTICE_FILE}: ${errorText(err)}`)
  }
  return notice
}

/** Record the notice as shown: Settings → Connections keeps what moved, and later launches show no notice. */
async function markNoticeShown(userDataDir: string, notice: FirstLaunchNotice, log: Log): Promise<void> {
  try {
    await writeJsonAtomicAsync(join(userDataDir, DEFAULT_SWITCH_FILE), { v: 1, from: 'embedded', to: 'local', ...notice.record, embeddedRemoved: notice.embeddedRemoved, shownAt: new Date().toISOString() })
    await fsp.rm(join(userDataDir, PENDING_NOTICE_FILE), { force: true })
  } catch (err) {
    log(`[Backend] Could not record the first-launch notice as shown (${errorText(err)}); it is shown again at the next launch`)
  }
}

/** The notice's dialog options (pure, for tests). `connected`: the daemon answered. */
export function firstLaunchNoticeOptions(notice: FirstLaunchNotice, connected: boolean, platform: NodeJS.Platform = process.platform): MessageBoxOptions {
  const { record } = notice
  const parts: string[] = []
  if (notice.embeddedRemoved) parts.push('Inside Studio (legacy) was removed in this version.')
  const left = notice.kept.length > 0 || record.notDone.length > 0
  parts.push(record.moved.length > 0 ? `Moved: ${record.moved.join(', ')}.` : left ? 'Moved: nothing.' : 'Moved: nothing; Studio held no settings or sign-ins the daemon keeps.')
  if (notice.kept.length > 0) parts.push(`Stays in Studio: ${notice.kept.map((i) => `${i.label} (${i.detail.replace(/\.$/, '')})`).join('; ')}.`)
  if (notice.identityNotShared) {
    parts.push('The daemon runs as its own runtime: agents made in Studio unlock there only after you restore the owner identity (Settings → Identity, or adf identity restore), once each has been opened with the owner identity available.')
  }
  if (record.notDone.length > 0) parts.push(`Not done yet, retried at the next start:\n${record.notDone.map((line) => `• ${line}`).join('\n')}`)
  parts.push(connected
    ? 'Agents set to start automatically now start in the daemon.'
    : 'Studio could not connect to the ADF daemon, so no agent runs yet. The connection dialog says why.')
  if (notice.keychainWritten && platform === 'darwin') {
    parts.push('macOS asks once whether the ADF daemon may read Studio\'s runtime key from the keychain. Choose "Always Allow".')
  }
  parts.push('Settings → Connections has the details.')
  return {
    type: record.notDone.length > 0 || !connected ? 'warning' : 'info',
    title: 'ADF daemon',
    message: connected ? 'Agents now run in a background service on this computer (the ADF daemon).' : 'Agents now run in a background service on this computer (the ADF daemon), but Studio could not connect to it.',
    detail: parts.join('\n\n'),
    buttons: ['OK', 'Open the Guide'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  }
}

/**
 * Once the main window is ready: the guard's dialog, the migration's one
 * sentence (docs/design/multi-runtime.md §7.3), then the first-launch notice
 * (after `ready`, the daemon connection, settles) and its record, or the
 * handover summary. Every dialog is parented to `window`. Never throws.
 */
export async function showBootNotices(opts: {
  report: HandoverReport | null
  notice: FirstLaunchNotice | null
  guard: GuardNotice | null
  /** The first launch after an older Studio's remote mode was migrated: one sentence (runtime-migration.ts). */
  migration?: string | null
  window: BrowserWindow
  /** Resolves true once connected, false when no daemon could be reached. */
  ready?: Promise<boolean>
  userDataDir: string
  log?: Log
  /** Studio is quitting or restarting (default: app 'before-quit' seen since boot, trackQuit). */
  quitting?: () => boolean
}): Promise<void> {
  trackQuit()
  const log = opts.log ?? defaultLog
  const { window } = opts
  const quitting = opts.quitting ?? (() => quitSeen)
  if (opts.guard) {
    await dialog.showMessageBox(window, { ...opts.guard, buttons: ['OK'], noLink: true }).catch((err) => log(`[Backend] The boot dialog could not be shown: ${errorText(err)}`))
  }
  if (opts.migration && !window.isDestroyed()) {
    log(`[Backend] Migration notice: ${opts.migration}`)
    await dialog.showMessageBox(window, { type: 'info', title: 'Connections', message: opts.migration, buttons: ['OK'], noLink: true }).catch((err) => log(`[Backend] The migration notice could not be shown: ${errorText(err)}`))
  }
  if (opts.notice) {
    const connected = opts.ready ? await opts.ready.catch(() => false) : true
    if (quitting() || window.isDestroyed()) {
      log('[Backend] Studio is quitting or restarting: the first-launch notice is not shown and stays pending for the next launch')
      return
    }
    try {
      const { response } = await dialog.showMessageBox(window, firstLaunchNoticeOptions(opts.notice, connected))
      await markNoticeShown(opts.userDataDir, opts.notice, log)
      log(`[Backend] First-launch notice shown${connected ? '' : ' (the daemon could not be reached)'}`)
      if (response === 1) await shell.openExternal(UPGRADE_GUIDE_URL)
    } catch (err) {
      log(`[Backend] The first-launch notice could not be shown (${errorText(err)}); it is shown at the next launch`)
    }
    return
  }
  if (opts.report) showHandoverSummary(opts.report, window)
}

