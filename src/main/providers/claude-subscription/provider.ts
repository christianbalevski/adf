import { IMAGE_ONLY_MEDIA } from '../media-capabilities'
import { createHash } from 'node:crypto'
import { totalmem } from 'node:os'
import type { LLMProvider, CreateMessageOptions } from '../provider.interface'
import type { ContentBlock, LLMMessage, LLMResponse } from '../../../shared/types/provider.types'
import type { ProviderType } from '../../../shared/constants/adf-defaults'
import { toProviderError } from '../ai-sdk-provider'
import { ANTHROPIC_EFFORTS, claudeLevels } from '../reasoning-levels'
import { logger } from '../../utils/logger'
import { getClaudeAuthManager } from './auth-manager'
import { ClaudeCodeSession, type SessionConfig, type ToolOutcome, type TurnResult } from './session'
import { buildTranscript, fingerprint, hasToolResults, toApiMessage, type ApiBlock } from './transcript'
import type { ClaudeSubscriptionProviderOptions } from './index'

/**
 * LLMProvider backed by the user's Claude plan through Claude Code.
 *
 * Each createMessage() continues a live Claude Code session when ADF's history
 * extends the one that session holds (the common case: the next step of a
 * tool loop, or the next user turn). Otherwise — first call, compaction,
 * edited history, app restart — a new session is started from ADF's history.
 * Sessions are pooled per process, not per provider instance, because hosts
 * rebuild providers freely.
 */

/** Each Claude Code process takes ~150-300 MB; past the cap, every turn of an extra agent spawns one. */
const MAX_SESSIONS = Math.max(8, Math.floor(totalmem() / 2 ** 31))
const IDLE_TTL_MS = 10 * 60_000
/** Waiting on ADF (tools, approvals) is not idleness. */
const AWAITING_TTL_MS = 60 * 60_000
/** For a session that ends with its turn, when the turn never does. */
const ENDING_TTL_MS = 60_000

const pool = new Set<ClaudeCodeSession>()
const inUse = new WeakSet<ClaudeCodeSession>()

function ttl(s: ClaudeCodeSession): number {
  if (s.endsWithTurn) return ENDING_TTL_MS
  return s.isAwaitingTools ? AWAITING_TTL_MS : IDLE_TTL_MS
}

function reap(): void {
  for (const s of pool) {
    if (s.isClosed) pool.delete(s)
    else if (!inUse.has(s) && s.idleForMs > ttl(s)) { s.close('idle timeout'); pool.delete(s) }
  }
}

const reaper = setInterval(reap, 30_000)
reaper.unref?.()

/** End every Claude Code process (shutdown, tests). */
export function closeAllClaudeSessions(): void {
  for (const s of pool) s.close('shutdown')
  pool.clear()
}
process.once('exit', closeAllClaudeSessions)

/**
 * End the kept processes of one agent loop (its promptCacheKey), or of every
 * loop. One that is answering a request ends with its turn.
 */
export function releaseClaudeSessions(reason: 'superseded' | 'agent stopped' | 'account changed', loopKey?: string): void {
  for (const s of pool) {
    if (loopKey !== undefined && s.loopKey !== loopKey) continue
    if (inUse.has(s)) s.endsWithTurn = true
    else { s.close(reason); pool.delete(s) }
  }
}

function admit(session: ClaudeCodeSession): void {
  pool.add(session)
  if (pool.size <= MAX_SESSIONS) return
  const victim = evictionVictim([...pool].filter((s) => !inUse.has(s) && s !== session))
  if (victim) { victim.close('evicted'); pool.delete(victim) }
}

type EvictionCandidate = Pick<ClaudeCodeSession, 'endsWithTurn' | 'isAwaitingTools' | 'idleForMs'>

/**
 * The session to close when the pool is full: one that ends with its
 * turn first, one an agent is mid-way through (waiting on its tools)
 * last, the least recently used within each.
 */
export function evictionVictim<T extends EvictionCandidate>(candidates: T[]): T | undefined {
  const rank = (s: T) => (s.endsWithTurn ? 0 : s.isAwaitingTools ? 2 : 1)
  return candidates.sort((a, b) => rank(a) - rank(b) || b.idleForMs - a.idleForMs)[0]
}

/**
 * Claude Code ignores a level it doesn't take (for the model, or at all) and
 * runs at its default, with no error. Check first, so the runtime fails plainly.
 */
function checkLevel(modelId: string, level: string): void {
  const levels = claudeLevels(modelId)?.levels ?? ANTHROPIC_EFFORTS
  if (levels.includes(level)) return
  const choice = levels.length > 0 ? `Pick one of ${levels.join(', ')}` : 'Set a reasoning budget or turn Reasoning off'
  throw new Error(`${modelId} has no reasoning level "${level}" on the Claude subscription. ${choice} in the agent's Reasoning setting.`)
}

/**
 * The agent's max tokens is deliberately not applied: Claude Code sizes each
 * request's output to the model's own maximum, and that cap also covers
 * thinking — a small one (e.g. the old 4096 default) lets a high-effort turn
 * spend it all thinking and end with no reply or tool call.
 */
export function sessionConfig(modelId: string, options: CreateMessageOptions): SessionConfig {
  const r = options.reasoning
  const budget = r?.max_tokens ?? options.thinkingBudget
  const enabled = r?.enabled ?? (r?.effort !== undefined || (budget !== undefined && budget > 0))
  const display = r?.exclude ? 'omitted' as const : 'summarized' as const
  if (enabled && r?.effort) checkLevel(modelId, r.effort)
  return {
    model: modelId,
    system: options.system,
    tools: options.tools ?? [],
    thinking: !enabled ? { type: 'disabled' }
      : budget ? { type: 'enabled', budgetTokens: budget, display }
        : { type: 'adaptive', display },
    // The stored level goes out as is: no mapping onto another scale.
    ...(enabled && r?.effort ? { effort: r.effort as NonNullable<SessionConfig['effort']> } : {}),
  }
}

// System prompt and tool list are stable objects across an agent's calls;
// hash each once.
const hashCache = new WeakMap<object, string>()
function hashOf(value: object | string): string {
  if (typeof value === 'string') return createHash('sha256').update(value).digest('hex')
  let h = hashCache.get(value)
  if (!h) {
    h = createHash('sha256').update(JSON.stringify(value)).digest('hex')
    hashCache.set(value, h)
  }
  return h
}

function hashConfig(config: SessionConfig): string {
  const { system, tools, ...rest } = config
  return hashOf(`${hashOf(system)}|${hashOf(tools)}|${JSON.stringify(rest)}`)
}

const fingerprintCache = new WeakMap<LLMMessage, string>()
function cachedFingerprint(msg: LLMMessage): string {
  let fp = fingerprintCache.get(msg)
  if (!fp) {
    fp = createHash('sha1').update(fingerprint(msg)).digest('base64')
    fingerprintCache.set(msg, fp)
  }
  return fp
}

/**
 * Tool results keyed by call id, with the images ADF attached right after
 * each result. Anything else in the message (text, media not following a
 * result) is returned as content to send alongside the batch.
 */
function toolOutcomes(msg: LLMMessage): { results: Map<string, ToolOutcome>; rest: ContentBlock[] } {
  const results = new Map<string, ToolOutcome>()
  const rest: ContentBlock[] = []
  let current: ToolOutcome | undefined
  for (const b of Array.isArray(msg.content) ? msg.content : []) {
    if (b.type === 'tool_result' && b.tool_use_id) {
      current = { content: b.content ?? '', isError: b.is_error }
      results.set(b.tool_use_id, current)
      continue
    }
    const match = b.type === 'image_url' ? b.image_url?.url.match(/^data:([^;]+);base64,(.+)$/) : null
    if (match && current) {
      (current.images ??= []).push({ mimeType: match[1], data: match[2] })
      continue
    }
    if ((b.type === 'input_audio' || b.type === 'video_url') && current) {
      current.content += `\n[${b.type === 'input_audio' ? 'audio' : 'video'} attachment omitted: not supported by Claude]`
      continue
    }
    // Text (or media after it) belongs to the user, not to a tool result.
    if (b.type === 'text') current = undefined
    rest.push(b)
  }
  return { results, rest }
}

type Plan =
  | { kind: 'tools'; session: ClaudeCodeSession; results: Map<string, ToolOutcome>; followUp: ApiBlock[] }
  | { kind: 'user'; session: ClaudeCodeSession; content: ApiBlock[] }

/**
 * Find a pooled session this call's history continues. Only the loop's own:
 * another loop can have the same config and history, but not the same dynamic
 * instructions.
 */
function planContinuation(key: string, loopKey: string | undefined, messages: LLMMessage[], fps: string[]): Plan | null {
  for (const session of pool) {
    if (session.isClosed || session.endsWithTurn || inUse.has(session) || session.loopKey !== loopKey || session.configKey !== key) continue
    const known = session.fingerprints
    // A session that never completed a turn holds content ADF doesn't know.
    if (known.length === 0 || known.length >= fps.length || !known.every((fp, i) => fp === fps[i])) continue
    const tail = messages.slice(known.length)

    if (session.isAwaitingTools) {
      // Tool results, optionally followed by user messages that arrived while
      // the tools ran (chat, injections) — those ride along with the batch.
      const [head, ...rest] = tail
      if (head.role !== 'user' || !hasToolResults(head) || rest.some((m) => m.role !== 'user' || hasToolResults(m))) continue
      const { results, rest: alongside } = toolOutcomes(head)
      if (!session.pendingToolIds.every((id) => results.has(id))) continue
      // Full content (text, images) of everything that came with the batch.
      const followUp = [
        ...(alongside.length > 0 ? toApiMessage({ role: 'user', content: alongside })?.content ?? [] : []),
        ...rest.flatMap((m) => toApiMessage(m)?.content ?? []),
      ]
      return { kind: 'tools', session, results, followUp }
    }

    if (tail.every((m) => m.role === 'user' && !hasToolResults(m))) {
      const content = tail.flatMap((m) => toApiMessage(m)?.content ?? [])
      if (content.length > 0) return { kind: 'user', session, content }
    }
  }
  return null
}

export class ClaudeSubscriptionProvider implements LLMProvider {
  readonly name: string
  readonly providerId: string
  readonly providerType: ProviderType = 'claude-subscription' as ProviderType
  readonly modelId: string
  /** Claude Code takes images; audio and video become text notes (transcript.ts). */
  readonly media = IMAGE_ONLY_MEDIA
  private readonly requestDelayMs: number

  constructor(opts: ClaudeSubscriptionProviderOptions) {
    this.name = opts.displayName
    this.providerId = opts.providerId
    this.modelId = opts.modelId
    this.requestDelayMs = opts.requestDelayMs ?? 0
    if (opts.extraParams && Object.keys(opts.extraParams).length > 0) {
      logger.warn(`[ClaudeSubscription] Custom request params are not supported through Claude Code and are ignored: ${Object.keys(opts.extraParams).join(', ')}`, { category: 'Provider' })
    }
  }

  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    if (this.requestDelayMs > 0) await new Promise((r) => setTimeout(r, this.requestDelayMs))
    reap()
    const config = sessionConfig(this.modelId, options)
    const key = hashConfig(config)
    const fps = options.messages.map(cachedFingerprint)
    const callbacks = { onTextDelta: options.onTextDelta, onThinkingDelta: options.onThinkingDelta, onToolCallStart: options.onToolCallStart, onToolCallDelta: options.onToolCallDelta }

    const oneShot = options.oneShot === true
    // A one-shot neither continues nor replaces a conversation.
    const plan = oneShot ? null : planContinuation(key, options.promptCacheKey, options.messages, fps)
    // Logged before anything that can wait on Claude Code, so a stalled call
    // still shows which path it took.
    const path = !plan ? 'new session' : plan.kind === 'tools' ? 'continue (tool results)' : 'continue (user message)'
    logger.info(`[ClaudeSubscription] createMessage: ${path} model=${this.modelId} tools=${config.tools.length}`, { category: 'Provider' })
    let session: ClaudeCodeSession | undefined
    let turn: Promise<TurnResult>
    try {
      if (plan) {
        session = plan.session
        inUse.add(session)
        turn = plan.kind === 'tools'
          ? session.sendToolResults(plan.results, options.dynamicInstructions, plan.followUp, callbacks, options.signal)
          : session.sendUser(plan.content, options.dynamicInstructions, callbacks, options.signal)
      } else {
        // After a compaction the loop's old session matches nothing any more,
        // and one left waiting on tools would stay an hour.
        if (!oneShot && options.promptCacheKey) releaseClaudeSessions('superseded', options.promptCacheKey)
        const { history, prompt } = splitForColdStart(options.messages)
        session = await ClaudeCodeSession.start(config, key, (sessionId, cwd) => buildTranscript(history, sessionId, cwd, this.modelId))
        session.endsWithTurn = oneShot
        if (!oneShot) session.loopKey = options.promptCacheKey
        inUse.add(session)
        admit(session)
        if (prompt === CONTINUE_PROMPT) {
          session.noteInjection(`Prompt "${CONTINUE_TEXT}" sent to resume the conversation in a new Claude Code session.`)
        }
        turn = session.sendUser(prompt, options.dynamicInstructions, callbacks, options.signal)
      }

      const result = await turn
      // Without fingerprints nothing continues a one-shot.
      if (!oneShot) session.fingerprints.splice(0, session.fingerprints.length, ...fps, cachedFingerprint({ role: 'assistant', content: result.content }))
      return this.toResponse(result)
    } catch (err) {
      throw toProviderError(err)
    } finally {
      if (session) {
        inUse.delete(session)
        if (session.endsWithTurn) session.finish()
      }
    }
  }

  endConversation(promptCacheKey: string): void {
    releaseClaudeSessions('agent stopped', promptCacheKey)
  }

  async validateConfig(): Promise<{ valid: boolean; error?: string }> {
    const status = await getClaudeAuthManager().getAuthStatus()
    if (status.authenticated) return { valid: true }
    if (!status.installed) return { valid: false, error: `Claude Code is not installed (${status.installUrl}). Sign in with Claude after installing it.` }
    return { valid: false, error: status.flowError ?? 'Not signed in to Claude. Sign in with Claude.' }
  }

  private toResponse(r: TurnResult): LLMResponse {
    return {
      id: r.messageId,
      content: r.content,
      stop_reason: r.stopReason,
      usage: {
        input_tokens: r.usage.input + r.usage.cacheRead + r.usage.cacheWrite,
        output_tokens: r.usage.output,
      },
      providerMetadata: {
        adf: {
          cacheReadTokens: r.usage.cacheRead,
          cacheWriteTokens: r.usage.cacheWrite,
          ...(r.usage.reasoning !== undefined ? { reasoningTokens: r.usage.reasoning } : {}),
          // Claude Code adds these itself; the loop labels them with this name.
          ...(r.injections.length > 0 ? { contextInjections: r.injections, contextSource: 'Claude Code' } : {}),
        },
        ...(r.rateLimit ? { claude: { rateLimit: r.rateLimit } } : {}),
      },
    }
  }
}

/**
 * History to seed a new session with, and the message that starts its first
 * request. A trailing tool-result message (restart mid tool loop) goes into
 * the history; the model is then asked to continue.
 */
export function splitForColdStart(messages: LLMMessage[]): { history: LLMMessage[]; prompt: ApiBlock[] } {
  const last = messages[messages.length - 1]
  if (last && last.role === 'user' && !hasToolResults(last)) {
    const prompt = toApiMessage(last)?.content
    if (prompt && prompt.length > 0) return { history: messages.slice(0, -1), prompt }
  }
  return { history: messages, prompt: CONTINUE_PROMPT }
}

const CONTINUE_TEXT = 'Continue.'
const CONTINUE_PROMPT: ApiBlock[] = [{ type: 'text', text: CONTINUE_TEXT }]
