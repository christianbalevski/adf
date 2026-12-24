/** The question about unsaved edits when a window closes or Studio quits. */
import { describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { RemoteQuitGate } from '../../src/main/backend/remote-access/quit-gate'
import { askBeforeUnload, QuitQuestions, settleUnsavedEdits } from '../../src/main/utils/unsaved-edits'

const OK = 0
const CANCEL = 1
/** `saved`: what the page answers to its beforeunload event. */
function page(saved: () => Promise<unknown>, destroyed = false) {
  let unload: ((event: { preventDefault: () => void }) => void) | undefined
  const win = {
    isDestroyed: () => destroyed,
    webContents: { isDestroyed: () => destroyed, executeJavaScript: vi.fn(saved), on: (_: string, listener: typeof unload) => { unload = listener } },
  }
  /** True: the page goes. */
  const close = () => { const preventDefault = vi.fn(); unload!({ preventDefault }); return preventDefault.mock.calls.length > 0 }
  return { win: win as unknown as BrowserWindow, close, js: win.webContents.executeJavaScript }
}

describe('closing a window whose page has unsaved text', () => {
  it.each([[OK, true], [CANCEL, false]])('answer %i: closes %s', (answer, closes) => {
    const { win, close } = page(async () => true)
    const ask = vi.fn(() => answer)
    askBeforeUnload(win, ask, () => false)
    expect(close()).toBe(closes)
    expect(ask).toHaveBeenCalledTimes(1)
  })

  it('does not ask when Studio is quitting already', () => {
    const { win, close } = page(async () => true)
    const ask = vi.fn(() => CANCEL)
    askBeforeUnload(win, ask, () => true)
    expect(close()).toBe(true)
    expect(ask).not.toHaveBeenCalled()
  })
})

describe('quitting', () => {
  it('asks for each window with unsaved text, and stops at Cancel', async () => {
    const saved = page(async () => true)
    const unsaved = page(async () => false)
    const ask = vi.fn(async () => OK)
    expect(await settleUnsavedEdits([saved.win, unsaved.win], ask)).toBe(true)
    expect(ask.mock.calls.map((c) => (c as unknown[])[0])).toEqual([unsaved.win])
    const later = page(async () => false)
    ask.mockResolvedValue(CANCEL)
    expect(await settleUnsavedEdits([unsaved.win, later.win], ask)).toBe(false)
    expect(later.js).not.toHaveBeenCalled()
  })

  it('is not held by a page that is gone, fails or does not answer', async () => {
    vi.useFakeTimers()
    const ask = vi.fn(async () => CANCEL)
    const done = settleUnsavedEdits([page(async () => false, true).win, page(async () => { throw new Error('crashed') }).win, page(() => new Promise(() => {})).win], ask)
    await vi.advanceTimersByTimeAsync(5000)
    expect(await done).toBe(true)
    expect(ask).not.toHaveBeenCalled()
    vi.useRealTimers()
  })
})

describe('the questions of a quit', () => {
  /** `text`, `computers`: the owner's answers, in order. */
  function quit(text: boolean[], computers: Array<'keep' | 'stop' | 'cancel'>, unasked = () => false) {
    const asked: string[] = []
    const gate = new RemoteQuitGate({
      daemonWouldStop: () => true, connectedCount: async () => 1, log: { log: () => {} },
      ask: async () => { asked.push('computers'); return computers.shift()! },
    })
    const questions = new QuitQuestions({ unasked, gate: () => gate, settle: async () => { asked.push('text'); return text.shift()! } })
    const left = vi.fn()
    const attempt = async () => { questions.ask(left); await new Promise((r) => setTimeout(r, 5)) }
    return { asked, gate, questions, left, attempt }
  }

  it.each(['keep', 'stop'] as const)('Cancel at either ends the quit, and the next one asks both again (%s)', async (last) => {
    const { asked, gate, questions, left, attempt } = quit([false, true, true], ['cancel', last])
    await attempt()
    expect(asked.splice(0)).toEqual(['text'])
    await attempt()
    expect(asked.splice(0)).toEqual(['text', 'computers'])
    expect(left).not.toHaveBeenCalled()
    expect(questions.settled).toBe(false)
    expect(gate.keepDaemonForThisQuit).toBe(false)
    await attempt()
    expect(asked).toEqual(['text', 'computers'])
    expect(left).toHaveBeenCalledTimes(1)
    expect(questions.settled).toBe(true)
    expect(gate.keepDaemonForThisQuit).toBe(last === 'keep')
  })

  it('a second quit while one is asked about adds no question', async () => {
    const { asked, questions, left, attempt } = quit([true], ['stop'])
    questions.ask(left)
    await attempt()
    expect(asked).toEqual(['text', 'computers'])
    expect(left).toHaveBeenCalledTimes(1)
  })

  it('quits while the question about the text is open belong to it: Cancel ends them all', async () => {
    let answer!: (button: number) => void
    const ask = vi.fn(() => new Promise<number>((r) => { answer = r }))
    const questions = new QuitQuestions({ unasked: () => false, gate: () => null, settle: () => settleUnsavedEdits([page(async () => false).win], ask) })
    const left = vi.fn()
    questions.ask(left)
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1))
    questions.ask(left)
    questions.ask(left)
    answer(CANCEL)
    await new Promise((r) => setTimeout(r, 5))
    expect(ask).toHaveBeenCalledTimes(1)
    expect(left).not.toHaveBeenCalled()
  })

  it('a quit nobody can answer goes on at once', () => {
    const { asked, questions, left } = quit([], [], () => true)
    questions.ask(left)
    expect(left).toHaveBeenCalledTimes(1)
    expect(asked).toEqual([])
  })

  it('a failed question about the text does not hold the quit, and the computers are still asked about', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const gate = { isAsking: false, hold: vi.fn(() => true) }
    const left = vi.fn()
    new QuitQuestions({ unasked: () => false, gate: () => gate, settle: () => Promise.reject(new Error('no window')) }).ask(left)
    await vi.waitFor(() => expect(left).toHaveBeenCalledTimes(1))
    expect(gate.hold).toHaveBeenCalledTimes(1)
    error.mockRestore()
  })
})
