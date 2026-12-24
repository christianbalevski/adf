/**
 * Unsaved edits when a window closes or Studio quits. The page saves what it
 * can and cancels its `beforeunload` when something is left (useDraft.ts);
 * here the owner is asked whether that is discarded.
 */
import type { BrowserWindow, MessageBoxSyncOptions } from 'electron'
import type { RemoteQuitGate } from '../backend/remote-access/quit-gate'

type Ask<Answer> = (win: BrowserWindow, options: MessageBoxSyncOptions) => Answer

/** A page that does not answer in this time does not hold the quit. */
const ANSWER_MS = 2000

const QUESTION: MessageBoxSyncOptions = {
  type: 'question',
  message: 'Discard your unsaved changes?',
  detail: 'This window has text that is not saved. OK discards it. Cancel keeps the window open.',
  buttons: ['OK', 'Cancel'],
  defaultId: 1,
  cancelId: 1,
  noLink: true,
}
const DISCARD = 0

/** Closing or reloading `win`: ask when its page has unsaved text. `leaving`: Studio is past asking. */
export function askBeforeUnload(win: BrowserWindow, ask: Ask<number>, leaving: () => boolean): void {
  win.webContents.on('will-prevent-unload', (event) => {
    // Here preventDefault lets the page go.
    if (leaving() || ask(win, QUESTION) === DISCARD) event.preventDefault()
  })
}

/**
 * Quitting closes the windows without asking their pages: they are asked
 * before. False: the owner keeps them open. `ask` must not block main: a
 * second quit would wait behind the question and ask again after a Cancel.
 */
export async function settleUnsavedEdits(windows: BrowserWindow[], ask: Ask<Promise<number>>): Promise<boolean> {
  for (const win of windows) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    let timer: ReturnType<typeof setTimeout> | undefined
    const settled = await Promise.race([
      win.webContents.executeJavaScript("window.dispatchEvent(new Event('beforeunload', { cancelable: true }))").catch(() => true),
      new Promise((resolve) => { timer = setTimeout(() => resolve(true), ANSWER_MS) }),
    ])
    clearTimeout(timer)
    if (settled === false && !win.isDestroyed() && await ask(win, QUESTION) !== DISCARD) return false
  }
  return true
}

export interface QuitQuestionsDeps {
  /** A quit nobody can answer (a signal, a session end, an update, a restart). */
  unasked: () => boolean
  /** settleUnsavedEdits over the open windows. */
  settle: () => Promise<boolean>
  /** The question about connected computers; null before the boot made it. */
  gate: () => Pick<RemoteQuitGate, 'hold' | 'isAsking'> | null
}

/**
 * What is asked when Studio quits: first the unsaved text, which the page
 * still has after a Cancel, then the connected computers. Cancel at either
 * ends the quit, and the next one asks both again.
 */
export class QuitQuestions {
  private approved = false
  private settling = false

  constructor(private readonly deps: QuitQuestionsDeps) {}

  /** Nothing (more) to ask: the quit goes on. */
  get settled(): boolean {
    return this.approved || this.deps.unasked()
  }

  /** Runs `go` once the quit may go on; never after a Cancel. */
  ask(go: () => void): void {
    if (this.settled) { go(); return }
    if (this.settling || this.deps.gate()?.isAsking) return
    this.settling = true
    void this.deps.settle().catch((err) => {
      console.error('[App] Could not ask about unsaved edits:', err)
      return true
    }).then((discarded) => {
      this.settling = false
      if (!discarded) { console.log('[App] Quit cancelled: unsaved edits are kept'); return }
      const leave = () => { this.approved = true; go() }
      if (this.settled || (this.deps.gate()?.hold(leave) ?? true)) leave()
    })
  }
}
