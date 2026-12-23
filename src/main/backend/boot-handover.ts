import { app, BrowserWindow, dialog } from 'electron'
import { join } from 'node:path'
import { decryptCredential, encryptCredential } from '../utils/credential-cipher'
import { showWindowlessMessageBox } from '../utils/windowless-dialog'
import { isObfuscationOnly as studioIsObfuscationOnly, keyringAvailable, studioSecretCipher } from '../utils/studio-safe-storage'
import { BootDialogDismissedError, showBootWindow } from '../utils/boot-window'
import { flushMainLogSync } from '../utils/main-log-file'
import type { AttachDecision } from './daemon-process'
import type { DaemonVersionInfo } from '../daemon/routes/meta-routes'
import { awaitKeychainAccess, openDaemonSecrets } from './daemon-secrets'
import type { VersionMismatchChoice } from './daemon-mode/connectors'
import {
  syncStudioRuntimeEntry,
  handoverNeedsKeychain,
  runHandover,
  DAEMON_TOKEN_FILE,
  REPLACED_TOKEN_MAX_AGE_DAYS,
  type HandoverDeps,
  type HandoverReport,
  type SessionConflict,
  type StudioSecretCodec,
} from './handover'

/**
 * The Electron side of the boot handover (design daemon-backend.md §8.2, §11):
 * its dependencies and summary, the accounts-conflict dialog, the
 * version-mismatch question and Studio's restarts. The moves themselves are
 * handover.ts (Electron-free, tested there).
 */

/** argv flag of Studio 0.8.x (agents inside Studio for one launch): ignored, and not carried over a restart. */
const RETIRED_SESSION_BACKEND_ARG = '--adf-session-backend=embedded'

/**
 * Linux without a Secret Service keyring: safeStorage falls back to
 * 'basic_text', a fixed key that only obfuscates. Not good enough for the
 * remote daemon token.
 */
export function isObfuscationOnly(): boolean {
  return studioIsObfuscationOnly()
}

/** Reads the `safe:` secrets Studio stored while it ran agents itself (studio-safe-storage.ts). */
const studioSecretCodec: StudioSecretCodec = {
  available: () => keyringAvailable(),
  decrypt: (stored) => studioSecretCipher.decrypt(stored),
}

function handoverDeps(userDataDir: string, extra: Partial<HandoverDeps> = {}, opts: { keychain?: boolean } = {}): HandoverDeps {
  // The keychain is opened only when something goes through it (no probe on every boot).
  const secrets = opts.keychain === false
    ? { backend: null, unavailable: 'Studio holds no runtime identity, owner phrase or MCP sign-in to share' }
    : openDaemonSecrets(process.env, { packaged: app.isPackaged })
  return {
    userDataDir,
    settingsPath: join(userDataDir, 'adf-settings.json'),
    studioSecrets: studioSecretCodec,
    daemonCipher: { encrypt: encryptCredential, decrypt: (raw) => decryptCredential(raw, '[Handover]') },
    daemonSecrets: secrets.backend,
    daemonSecretsUnavailable: secrets.unavailable,
    chooseSession: chooseSessionDialog,
    ...extra,
  }
}

/** §11: both sides hold a session of one provider for different accounts; the user keeps one. */
async function chooseSessionDialog(conflict: SessionConflict): Promise<'studio' | 'daemon'> {
  const buttons = [`Keep ${conflict.studio.account} (Studio)`, `Keep ${conflict.daemon.account} (daemon)`]
  const { response } = await showWindowlessMessageBox(`${conflict.label}: choose which account to keep (Studio: ${conflict.studio.account}; daemon: ${conflict.daemon.account})`, {
    type: 'question',
    title: `${conflict.label}: two accounts`,
    message: `Studio and the ADF daemon are signed in to ${conflict.label.replace(/ session$/, '')} with different accounts.`,
    detail: `Studio: ${conflict.studio.account}\nDaemon: ${conflict.daemon.account}\n\nThe daemon keeps one session. The other account is signed out here and kept, encrypted, in ${conflict.replacedDir} for up to ${REPLACED_TOKEN_MAX_AGE_DAYS} days (the summary names the file). To use it in the daemon, stop the daemon and replace ${DAEMON_TOKEN_FILE} with that file.`,
    buttons,
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  })
  const choice = response === 1 ? 'daemon' : 'studio'
  console.log(`[Handover] ${conflict.label}: the user kept the ${choice === 'studio' ? `Studio session (${conflict.studio.account})` : `daemon session (${conflict.daemon.account})`}`)
  return choice
}

/**
 * Boot: the handover into the daemon (handover.ts). Runs before any backend
 * handler exists and before the daemon is started or attached. Never throws.
 */
export async function runBootHandover(userDataDir: string): Promise<HandoverReport | null> {
  try {
    const keychain = await handoverNeedsKeychain(userDataDir)
    // The handover's keychain reads are sync: read it async first, so a macOS
    // access prompt waits with Studio responsive, logged and on screen.
    if (keychain) {
      await awaitKeychainAccess(process.env, {
        log: (line) => console.log(line),
        onSlow: () => {
          flushMainLogSync()
          try {
            showBootWindow(`Waiting for the OS keychain. macOS may be asking whether ${app.isPackaged ? 'ADF Studio' : 'Electron (npm run dev)'} may use its "ADF" keychain items: answer that prompt. It can open behind other windows.`)
          } catch { /* the log line stands */ }
        },
      })
    }
    return await runHandover(handoverDeps(userDataDir, {}, { keychain }))
  } catch (err) {
    console.error('[Handover] The handover at boot failed; every source is kept and the next start retries:', err)
    return null
  }
}

/** After a handover that moved something or needs attention: one dialog, over the main window. */
export function showHandoverSummary(report: HandoverReport | null, window: BrowserWindow | null): void {
  if (!report || (!report.changed && !report.failed)) return
  const lines = report.items
    .filter((item) => item.outcome !== 'unchanged')
    .map((item) => `• ${item.label}: ${item.outcome}${item.pending ? ', retried at the next start' : ''} (${item.detail})`)
  const options = {
    type: (report.failed ? 'warning' : 'info') as 'warning' | 'info',
    title: 'ADF daemon',
    message: report.failed ? 'Studio moved its settings and sign-ins to the ADF daemon, but not all of them.' : 'Studio moved its settings and sign-ins to the ADF daemon.',
    detail: `${lines.join('\n')}${report.failed ? '\n\nWhat is not done was left where it was; Studio retries at the next start. Details are in the main log.' : ''}`,
    buttons: ['OK'],
    noLink: true,
  }
  void (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options)).catch(() => {})
}

/**
 * §8.2 step 3: a daemon of another client API version runs. The user picks
 * "Restart the daemon with Studio's version" or quits Studio (the daemon, its
 * agents and its sign-ins stay as they are). A restart of a daemon Studio did
 * not start, or one other clients use, is named as such.
 */
export async function askVersionMismatch(
  decision: Extract<AttachDecision, { kind: 'version-mismatch' }>,
  running: DaemonVersionInfo,
  clients: Array<{ client: string; version: string }> | null,
  window: () => BrowserWindow | null,
): Promise<VersionMismatchChoice> {
  const others = (clients ?? []).filter((c) => c.client !== 'studio' || c.version !== app.getVersion())
  const warnings: string[] = []
  if (running.startedBy !== 'studio') warnings.push(`This daemon was started by ${running.startedBy === 'cli' ? 'the ADF CLI (adf daemon start)' : 'a service manager'}, not Studio; its replacement keeps that, so quitting Studio does not stop it.`)
  if (others.length > 0) warnings.push(`Connected to it now: ${others.map((c) => `${c.client} ${c.version}`).join(', ')}. A restart disconnects them.`)
  if (clients === null) warnings.push('Studio cannot tell which other clients use it (an older daemon).')
  const risky = warnings.length > 0
  const buttons = [risky ? 'Restart It Anyway' : 'Restart the Daemon with Studio\'s Version', 'Quit Studio']
  const options = {
    type: 'warning' as const,
    title: 'ADF daemon version',
    message: `The running ADF daemon is version ${running.version}; this Studio is ${app.getVersion()}.`,
    detail: `${decision.message}\n\nRestart stops that daemon (pid ${running.pid}) and its agents, then starts this Studio's daemon and its autostart agents.${risky ? `\n\n${warnings.join('\n')}` : ''}\n\nQuitting Studio leaves that daemon, its agents and its sign-ins as they are.`,
    buttons,
    defaultId: risky ? 1 : 0,
    cancelId: 1,
    noLink: true,
  }
  // The main window stays hidden until ready-to-show: a sheet on it would not be seen.
  const shown = window()
  const win = shown && !shown.isDestroyed() && shown.isVisible() ? shown : null
  let response: number
  try {
    ({ response } = await (win ? dialog.showMessageBox(win, options) : showWindowlessMessageBox(`daemon version ${running.version} (pid ${running.pid}) differs from Studio ${app.getVersion()}: restart it or quit`, options)))
  } catch (err) {
    // The user closed Studio while the question was open: no answer, so no restart.
    if (!(err instanceof BootDialogDismissedError)) throw err
    console.log(`[Backend] The daemon version question was dismissed (${err.message}); Studio does not restart`)
    return 'dismissed'
  }
  if (response === 0) return 'restart'
  console.log('[Backend] Quitting Studio, as the user chose (daemon version mismatch)')
  app.quit()
  return 'quit'
}

let relaunching = false

/** A restart has started (app.relaunch is set): its quit is not held by another question. */
export function isRelaunching(): boolean {
  return relaunching
}

/**
 * One restart per process: each app.relaunch() starts one more instance at
 * quit, so a second request (the window's answer and main's fallback, or
 * two clicks) is logged and dropped.
 */
function relaunchStarted(reason: string): boolean {
  if (relaunching) {
    console.log(`[Backend] Studio is already restarting; not restarting again for: ${reason}`)
    return true
  }
  relaunching = true
  return false
}

/**
 * Under electron-vite (npm run dev) app.relaunch() brings nothing back: the
 * dev server and its renderer URL go with this process. Said once, in the
 * log and in a dialog when a window has focus, instead of Studio vanishing.
 */
function noteDevRelaunch(): void {
  if (app.isPackaged !== false || !process.env.ELECTRON_RENDERER_URL) return
  const line = `Development build: Studio quits now and does not start again by itself. Run npm run dev again to start it.`
  console.warn(`[Backend] ${line}`)
  const win = BrowserWindow?.getFocusedWindow?.()
  if (win) dialog.showMessageBoxSync(win, { type: 'info', message: 'Run npm run dev again', detail: line, buttons: ['OK'], noLink: true })
}

/** After an owner import: Studio's runtime entry with a delegation the new owner signs. */
export async function syncRuntimeEntryAfterImport(userDataDir: string, phrase: string): Promise<string> {
  const sync = await syncStudioRuntimeEntry(handoverDeps(userDataDir), { ownerPhrase: phrase })
  return `${sync.outcome} (${sync.detail})`
}

/** Restart Studio. */
export function relaunchStudio(reason: string): void {
  if (relaunchStarted(reason)) return
  console.log(`[Backend] Restarting Studio: ${reason}`)
  noteDevRelaunch()
  app.relaunch({ args: process.argv.slice(1).filter((arg) => arg !== RETIRED_SESSION_BACKEND_ARG) })
  app.quit()
}
