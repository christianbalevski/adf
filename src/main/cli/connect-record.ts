// `adf connect --record`: the turns of a Claude Code conversation, added to
// the agent's history. Claude Code's hooks call one more tool of the MCP
// server that the conversation already uses, so nothing else has to run and
// the server knows whether load_agent was called. The tool is not listed: the
// model must not write history.

import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, rmSync, statSync, existsSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DaemonError } from '../../shared/daemon-client/types'
import type { HarnessTurn } from '../../shared/types/harness.types'
import { sliceWellFormed } from '../../shared/utils/well-formed'

export const RECORD_TOOL = 'record_turn'
const MAX_MESSAGE = 40_000
const MAX_WAITING = 50
/** How long Claude Code keeps a conversation that can be resumed, by default. */
const SESSION_FILE_DAYS = 30

export type SendTurn = (turn: Omit<HarnessTurn, 'harness'>) => Promise<unknown>

const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const clipped = (value: string): string =>
  value.length <= MAX_MESSAGE ? value : `${sliceWellFormed(value, 0, MAX_MESSAGE)}\n\n[Cut at ${MAX_MESSAGE} of ${value.length} characters.]`

/** The conversations that loaded the agent, kept as empty files: a resumed conversation gets a new server and does not load it again. */
export class LoadedSessions {
  private readonly prefix: string
  constructor(private readonly dir: string, agent: string) {
    this.prefix = createHash('sha256').update(agent).digest('hex').slice(0, 16)
  }

  private file(session: string): string { return join(this.dir, `${this.prefix}-${session}`) }

  /** Also marks it as used: a conversation can go on for longer than SESSION_FILE_DAYS. */
  has(session: string): boolean {
    const file = this.file(session)
    if (!existsSync(file)) return false
    try { utimesSync(file, new Date(), new Date()) } catch { /* its age stays */ }
    return true
  }

  add(session: string): void {
    mkdirSync(this.dir, { recursive: true })
    const oldest = Date.now() - SESSION_FILE_DAYS * 86_400_000
    for (const name of readdirSync(this.dir)) {
      const file = join(this.dir, name)
      try { if (statSync(file).mtimeMs < oldest) rmSync(file) } catch { /* another server removed it */ }
    }
    writeFileSync(this.file(session), '')
  }
}

export class TurnRecorder {
  private session: string | null = null
  private prompts: string[] = []
  private waiting: Array<Omit<HarnessTurn, 'harness'>> = []
  private announced = false
  private flushing: Promise<string | null> = Promise.resolve(null)
  /** The agent was loaded before the first hook: the user wrote while this server was still starting. */
  private loadedEarly = false

  constructor(private readonly name: string, private readonly send: SendTurn, private readonly sessions: Pick<LoadedSessions, 'has' | 'add'>) {}

  /** load_agent was called. False when no hook has reached this server yet: only the next one shows whether it can record. */
  loaded(): boolean {
    if (!this.session) { this.loadedEarly = true; return false }
    this.sessions.add(this.session)
    return true
  }

  /** One hook call. Returns what to show the user, if anything. */
  async hook(input: Record<string, unknown>): Promise<string | null> {
    const session = text(input.session)
    if (!/^[\w-]{1,100}$/.test(session)) return null
    // /clear starts another conversation on the same server.
    if (session !== this.session) this.prompts = []
    this.session = session
    if (this.loadedEarly) { this.loadedEarly = false; this.sessions.add(session) }
    if (input.event === 'prompt') {
      // Until the agent is loaded, an interrupted turn has nothing to do with it.
      if (!this.sessions.has(session)) this.prompts = []
      if (text(input.text).trim()) this.prompts.push(text(input.text))
      return null
    }
    if (input.event !== 'stop') return null
    // An interrupted turn has no stop: its prompt goes with the next one.
    const prompts = this.prompts.splice(0)
    if (!this.sessions.has(session)) return null
    const messages: HarnessTurn['messages'] = prompts.map((prompt) => ({ role: 'user', text: clipped(prompt) }))
    if (text(input.text).trim()) messages.push({ role: 'assistant', text: clipped(text(input.text)) })
    const model = text(input.model)
    if (messages.length) {
      this.waiting.push({ key: `claude-code:${session}:${randomUUID()}`, messages, ...(/^[\w.:/@[\]-]{1,100}$/.test(model) ? { model } : {}) })
    }
    return this.flush()
  }

  /** One at a time: a hook that Claude Code stopped waiting for can still be sending. */
  private flush(): Promise<string | null> {
    return this.flushing = this.flushing.then(() => this.sendWaiting())
  }

  /** Oldest first, so history keeps its order. The key makes a repeat harmless. */
  private async sendWaiting(): Promise<string | null> {
    if (!this.waiting.length) return null
    let lost = 0
    while (this.waiting.length > MAX_WAITING) { this.waiting.shift(); lost++ }
    let refused = ''
    try {
      while (this.waiting.length) {
        try {
          await this.send(this.waiting[0])
        } catch (err) {
          // Malformed or too large: it would be refused every time, and hold up the turns after it.
          if (!(err instanceof DaemonError) || (err.status !== 400 && err.status !== 413)) throw err
          refused = `A turn cannot be saved to ${this.name}'s history: ${err.message}`
        }
        this.waiting.shift()
      }
    } catch (err) {
      const count = this.waiting.length === 1 ? 'The last turn is' : `The last ${this.waiting.length} turns are`
      return (refused ? `${refused} ` : '') + `${count} not in ${this.name}'s history: ${err instanceof Error ? err.message : String(err)} ADF tries again after your next message in this conversation.` +
        (lost ? ` ${lost} older turns were dropped.` : '')
    }
    if (refused) return refused
    if (this.announced) return null
    this.announced = true
    return `This conversation is saved to ${this.name}'s history in ADF.`
  }
}
