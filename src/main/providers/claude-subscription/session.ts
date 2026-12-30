import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type {
  Options, Query, SDKMessage, SDKUserMessage, SDKRateLimitInfo, SessionStore, HookCallbackMatcher,
} from '@anthropic-ai/claude-agent-sdk'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { ToolProviderFormat } from '../../../shared/types/tool.types'
import type { ContentBlock, ReasoningLevels } from '../../../shared/types/provider.types'
import { parseToolInput } from '../tool-input'
import { logger } from '../../utils/logger'
import { lazyRequire } from '../../utils/lazy-require'
import { requireClaudeCode, claudeCodeEnv } from './claude-code'
import { recordSubscriptionUsage } from '../subscription-usage'
import { fromClaudeRateLimit } from '../subscription-usage/adapters'
import {
  MCP_SERVER_NAME, claudeToolAlias, fromClaudeToolName, toClaudeToolName, toolAliasMap,
  type ApiBlock, type TranscriptEntry,
} from './transcript'

/**
 * One live Claude Code process running one ADF conversation.
 *
 * ADF stays the agent: Claude Code's built-in tools are all disabled and ADF's
 * tools are exposed through an in-process MCP server whose handlers do not run
 * anything. When the model stops for tool use, the response is handed back to
 * ADF as an ordinary `tool_use` stop. ADF executes the tools with its own
 * permissions and audit trail, and the next createMessage() hands the results
 * back; Claude Code's (possibly sequential) handler calls pick them up and the
 * same request loop continues.
 */

type Sdk = typeof import('@anthropic-ai/claude-agent-sdk')
let sdkPromise: Promise<Sdk> | null = null
// ESM-only package; loaded lazily so ADF starts without it being touched.
const loadSdk = (): Promise<Sdk> => (sdkPromise ??= import('@anthropic-ai/claude-agent-sdk'))
// The MCP server half of the SDK is slow to load and needed only once a session starts.
const mcpTypes = lazyRequire<typeof import('@modelcontextprotocol/sdk/types.js')>('@modelcontextprotocol/sdk/types.js')
const mcpServerModule = lazyRequire<typeof import('@modelcontextprotocol/sdk/server/mcp.js')>('@modelcontextprotocol/sdk/server/mcp.js')

export interface SessionConfig {
  model: string
  system: string
  tools: ToolProviderFormat[]
  thinking: NonNullable<Options['thinking']>
  effort?: NonNullable<Options['effort']>
}

export interface TurnUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning?: number
}

export interface TurnResult {
  messageId: string
  content: ContentBlock[]
  stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence'
  usage: TurnUsage
  rateLimit?: SDKRateLimitInfo
  /** Model input added outside ADF's messages since the last response, verbatim. */
  injections: string[]
}

export interface TurnCallbacks {
  onTextDelta?: (delta: string) => void
  onThinkingDelta?: (delta: string) => void
  onToolCallStart?: (name: string) => void
  onToolCallDelta?: (json: string) => void
}

export interface ToolOutcome {
  content: string
  isError?: boolean
  /** Images ADF attached to this result (base64). */
  images?: Array<{ data: string; mimeType: string }>
}

/** Error carrying the status the executor's error classification expects. */
export class ClaudeProviderError extends Error {
  constructor(message: string, readonly status?: number, readonly responseHeaders?: Record<string, string>) {
    super(message)
    this.name = 'ClaudeProviderError'
  }
}

/** Push-driven async iterable feeding user messages into the SDK. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = []
  private waiter: ((r: IteratorResult<SDKUserMessage>) => void) | null = null
  private done = false

  push(item: SDKUserMessage): void {
    if (this.done) return
    if (this.waiter) {
      const w = this.waiter
      this.waiter = null
      w({ value: item, done: false })
    } else {
      this.items.push(item)
    }
  }

  end(): void {
    this.done = true
    this.waiter?.({ value: undefined, done: true })
    this.waiter = null
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift()
        if (item) return Promise.resolve({ value: item, done: false })
        if (this.done) return Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve) => { this.waiter = resolve })
      },
    }
  }
}

type BuiltBlock = { type: string; text: string; id?: string; name?: string; json: string; input?: unknown }

/** Accumulates one API message, from raw stream events or a whole message. */
class MessageBuilder {
  id = ''
  blocks: BuiltBlock[] = []
  stopReason: string | null = null
  usage: TurnUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  thinkingEstimate = 0

  reasoningTokens(): number | undefined {
    const reported = this.usage.reasoning ?? 0
    // Last resort when neither count arrived: ~4 chars per token of the
    // visible (summarized) trace.
    const chars = this.blocks.reduce((n, b) => n + (b.type === 'thinking' ? b.text.length : 0), 0)
    const best = Math.max(reported, this.thinkingEstimate, Math.ceil(chars / 4))
    return best > 0 || this.usage.reasoning !== undefined ? best : undefined
  }

  toContent(aliases: ReadonlyMap<string, string>): ContentBlock[] {
    const out: ContentBlock[] = []
    for (const b of this.blocks) {
      if (b.type === 'thinking' && b.text) out.push({ type: 'thinking', thinking: b.text })
      else if (b.type === 'text' && b.text) out.push({ type: 'text', text: b.text })
      else if (b.type === 'tool_use' && b.id && b.name) {
        const name = fromClaudeToolName(b.name, aliases)
        out.push({ type: 'tool_use', id: b.id, name, input: b.input ?? parseToolInput(b.json || '{}') })
      }
    }
    return out
  }

  toolUseIds(): string[] {
    return this.blocks.filter((b) => b.type === 'tool_use' && b.id).map((b) => b.id!)
  }

  /** A complete (non-streamed) message, e.g. Claude Code's non-streaming fallback. */
  static fromMessage(message: { id: string; content: unknown[]; stop_reason?: string | null; usage?: Partial<RawUsage> }): MessageBuilder {
    const m = new MessageBuilder()
    m.id = message.id
    m.stopReason = message.stop_reason ?? null
    for (const raw of message.content as Array<Record<string, unknown>>) {
      const type = String(raw.type)
      m.blocks.push({
        type,
        text: type === 'text' ? String(raw.text ?? '') : type === 'thinking' ? String(raw.thinking ?? '') : '',
        id: raw.id as string | undefined,
        name: raw.name as string | undefined,
        json: '',
        input: type === 'tool_use' ? raw.input ?? {} : undefined,
      })
    }
    const u = message.usage ?? {}
    m.usage = {
      input: u.input_tokens ?? 0,
      output: u.output_tokens ?? 0,
      cacheRead: u.cache_read_input_tokens ?? 0,
      cacheWrite: u.cache_creation_input_tokens ?? 0,
    }
    return m
  }
}

/** The model name Claude Code gives assistant messages it makes up itself. */
const SYNTHETIC_MODEL = '<synthetic>'

type SyntheticAssistant = { id?: string; text: string; stopReason?: string }

/** A Claude Code-authored assistant message, recognized by its model, not its text. */
function syntheticAssistant(message: unknown): SyntheticAssistant | null {
  const m = message as { id?: unknown; role?: unknown; model?: unknown; content?: unknown; stop_reason?: unknown } | undefined
  if (!m || m.model !== SYNTHETIC_MODEL || (m.role !== undefined && m.role !== 'assistant')) return null
  const blocks = Array.isArray(m.content) ? m.content as Array<{ type?: string; text?: string }>
    : typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : []
  return {
    ...(typeof m.id === 'string' && m.id ? { id: m.id } : {}),
    text: blocks.map((b) => (b.type === 'text' ? b.text ?? '' : '')).join('\n').trim(),
    ...(typeof m.stop_reason === 'string' ? { stopReason: m.stop_reason } : {}),
  }
}

const SESSION_ROOT = join(tmpdir(), 'adf-claude-code')
const STALE_MS = 24 * 60 * 60_000
const projectsDir = () => join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects')

let swept = false
/**
 * Remove leftovers of sessions a previous run never closed (crash, kill).
 * Only day-old entries: a concurrent process may own newer ones.
 */
async function sweepStale(): Promise<void> {
  if (swept) return
  swept = true
  for (const [root, match] of [[SESSION_ROOT, () => true], [projectsDir(), (d: string) => d.includes('adf-claude-code-')]] as const) {
    try {
      for (const dir of await readdir(root)) {
        const path = join(root, dir)
        if (match(dir) && Date.now() - (await stat(path)).mtimeMs > STALE_MS) await rm(path, { recursive: true, force: true })
      }
    } catch { /* best effort */ }
  }
}

function contextHook(get: () => string | undefined): Partial<Record<'PostToolBatch', HookCallbackMatcher[]>> {
  return {
    PostToolBatch: [{
      hooks: [async () => {
        const additionalContext = get()
        return additionalContext
          ? { hookSpecificOutput: { hookEventName: 'PostToolBatch' as const, additionalContext } }
          : {}
      }],
    }],
  }
}

function toolsServer(tools: ToolProviderFormat[], onCall: (toolUseId: string) => Promise<CallToolResult>): McpServer {
  const { McpServer } = mcpServerModule()
  const { CallToolRequestSchema, ListToolsRequestSchema } = mcpTypes()
  const server = new McpServer({ name: MCP_SERVER_NAME, version: '1.0.0' }, { capabilities: { tools: {} } })
  server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({
      name: claudeToolAlias(t.name),
      description: t.description,
      inputSchema: { type: 'object', ...t.input_schema } as { type: 'object'; [k: string]: unknown },
      // Never hide ADF tools behind Claude Code's deferred tool search.
      _meta: { 'anthropic/alwaysLoad': true },
    })),
  }))
  server.server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const toolUseId = (req.params._meta as Record<string, unknown> | undefined)?.['claudecode/toolUseId']
    if (typeof toolUseId !== 'string') {
      return { content: [{ type: 'text', text: 'Tool call is missing its id; cannot route it to ADF.' }], isError: true }
    }
    return onCall(toolUseId)
  })
  return server
}

function toCallToolResult(outcome: ToolOutcome): CallToolResult {
  return {
    content: [
      { type: 'text', text: outcome.content },
      ...(outcome.images ?? []).map((img) => ({ type: 'image' as const, data: img.data, mimeType: img.mimeType })),
    ],
    ...(outcome.isError ? { isError: true } : {}),
  }
}

type State = 'running' | 'awaiting_tools' | 'idle' | 'closed'

/**
 * While a session is 'running' (a request of ours is in flight), Claude Code
 * must send some SDK message at least this often, or the session fails with a
 * transient error the executor retries. Waiting on ADF ('awaiting_tools':
 * tools, owner approval) and idleness are never limited. The longest healthy
 * silence found is a stream that sends headers and then nothing: a silent
 * stream retry at 300 s, then the non-streaming fallback at 600 s. On Claude
 * Code 2.1.309 the fallback's first ping comes at 630 s. Without that
 * heartbeat (2.1.248, or 2.1.309 with CLAUDE_ENABLE_BYTE_WATCHDOG=0) the
 * fallback is cut at 300 s and the first message comes at about 900 s.
 */
export const SILENCE_LIMIT_MS = 20 * 60_000

/**
 * Why a session closed, as logged. A fixed set: failures are named by their
 * status, never their message (it can carry provider detail).
 */
export type CloseReason =
  | 'idle timeout' | 'evicted' | 'superseded' | 'finished' | 'aborted' | 'silent'
  | `failed (status ${number})` | 'exited' | 'crashed' | 'truncated or refused' | 'shutdown' | 'agent stopped' | 'account changed'

export class ClaudeCodeSession {
  /** Fingerprints of the ADF messages this session's conversation contains. */
  readonly fingerprints: string[] = []
  readonly configKey: string
  /** Nothing continues it (compaction, model_invoke, or its loop was released meanwhile). */
  endsWithTurn = false
  /** The agent loop this conversation is of (CreateMessageOptions.promptCacheKey). */
  loopKey: string | undefined
  private state: State = 'idle'
  private query!: Query
  private input = new InputQueue()
  private builder: MessageBuilder | null = null
  /** A response that ended without a stop reason or marker, until Claude Code shows whether it kept it. */
  private held: MessageBuilder | null = null
  /** Tool calls of the response last handed to ADF. */
  private deliveredToolIds: string[] = []
  /** Handlers Claude Code called, waiting for ADF's result. */
  private parked = new Map<string, (r: CallToolResult) => void>()
  /** ADF results whose handler Claude Code hasn't called yet (it runs tools one by one). */
  private ready = new Map<string, CallToolResult>()
  private streamedIds = new Set<string>()
  private waiter: { resolve: (r: TurnResult) => void; reject: (e: Error) => void; callbacks: TurnCallbacks } | null = null
  private idleWaiters: Array<() => void> = []
  private failure: Error | null = null
  private apiError: string | null = null
  private rateLimit?: SDKRateLimitInfo
  private pendingContext: string | undefined
  private lastCallContext: string | undefined
  private lastUsed = Date.now()
  /** Restarted by every request and every SDK message; see SILENCE_LIMIT_MS. */
  private silence!: ReturnType<typeof setTimeout>
  private injections: string[] = []
  private syntheticNoted = new Set<string>()
  private prefixNoted = false
  private readonly cwd: string
  private readonly aliases: Map<string, string>

  private constructor(readonly config: SessionConfig, configKey: string) {
    this.configKey = configKey
    this.cwd = join(SESSION_ROOT, randomUUID())
    this.aliases = toolAliasMap(config.tools.map((t) => t.name))
  }

  /**
   * Start Claude Code. `history` (ADF messages already converted to a
   * transcript) seeds the conversation via a resumed session.
   */
  static async start(config: SessionConfig, configKey: string, history: (sessionId: string, cwd: string) => TranscriptEntry[]): Promise<ClaudeCodeSession> {
    const session = new ClaudeCodeSession(config, configKey)
    await session.launch(history)
    return session
  }

  private async launch(history: (sessionId: string, cwd: string) => TranscriptEntry[]): Promise<void> {
    const [{ query }, install] = await Promise.all([loadSdk(), requireClaudeCode()])
    void sweepStale()
    await mkdir(this.cwd, { recursive: true })

    const sessionId = randomUUID()
    const entries = history(sessionId, this.cwd)
    // Claude Code mirrors its transcript here. ADF keeps its own history; the
    // mirror is read only for the context Claude Code adds on its own, so the
    // loop can show it. load() serves the seed for --resume.
    const store: SessionStore = {
      append: async (_key, batch) => { this.collectInjections(batch) },
      load: async () => (entries.length > 0 ? entries : null),
    }

    const env = claudeCodeEnv({
      // ADF manages context (compaction, tool-output limits) itself.
      DISABLE_AUTO_COMPACT: '1',
      // Claude Code refuses requests near its idea of the model's window with
      // a local "Prompt is too long" (no API call). With nonessential traffic
      // off (below) it skips the remote model config, so a model missing from
      // its built-ins gets an assumed 200k window and blocks at ~177k. The API
      // is the authority on the window; never block locally.
      CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE: '1000000000',
      MAX_MCP_OUTPUT_TOKENS: '1000000',
      ENABLE_TOOL_SEARCH: 'false',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
      // Tool calls wait on ADF (approvals, long tools); never time them out.
      MCP_TOOL_TIMEOUT: '100000000',
      // Keep Claude Code's own additions to the model input to the minimum:
      // no token countdown, no silent-turn reminder (ADF handles silent turns
      // itself), no CLAUDE.md files, no auto-memory, no skills.
      CLAUDE_CODE_TOTAL_TOKENS_REMINDER: 'off',
      CLAUDE_CODE_SILENT_TURN_REMINDER: 'off',
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1',
    })

    const mcp = toolsServer(this.config.tools, (id) => this.onToolCall(id))
    this.query = query({
      prompt: this.input,
      options: {
        pathToClaudeCodeExecutable: install.path,
        model: this.config.model,
        systemPrompt: this.config.system,
        tools: [],
        mcpServers: { [MCP_SERVER_NAME]: { type: 'sdk', name: MCP_SERVER_NAME, instance: mcp } },
        // Claude Code only relays calls; ADF applies its own permissions when
        // it executes them.
        allowedTools: this.config.tools.map((t) => toClaudeToolName(t.name)),
        hooks: contextHook(() => this.takeContext()),
        settingSources: [],
        strictMcpConfig: true,
        skills: [],
        plugins: [],
        includePartialMessages: true,
        verbatimPrompts: true,
        thinking: this.config.thinking,
        ...(this.config.effort ? { effort: this.config.effort } : {}),
        // ADF's loop is the record. The mirror needs Claude Code's local
        // transcript; cleanup() removes it when the session ends.
        sessionStore: store,
        sessionStoreFlush: 'eager',
        ...(entries.length > 0 ? { resume: sessionId } : {}),
        cwd: this.cwd,
        env,
        stderr: (data) => logger.debug(`[ClaudeCode] ${data.trim()}`, { category: 'Provider' }),
      },
    })
    this.silence = setTimeout(() => {
      if (this.state === 'running') this.fail(new ClaudeProviderError(`Claude Code sent nothing for ${SILENCE_LIMIT_MS / 60_000} minutes.`, 504), 'silent')
    }, SILENCE_LIMIT_MS)
    this.silence.unref?.()
    void this.pump()
  }

  // --- context Claude Code adds ---------------------------------------------

  /**
   * Record model input Claude Code adds itself (environment, model, account
   * email, date; the system prompt prefix), verbatim, for the loop. The
   * attachments carrying ADF's own content are skipped (see below).
   */
  private collectInjections(batch: Array<Record<string, unknown>>): void {
    for (const e of batch) {
      if (e.type === 'assistant') {
        // API errors are synthetic too; they are reported as errors (handle()).
        const synthetic = e.isApiErrorMessage || e.error ? null : syntheticAssistant(e.message)
        if (synthetic) this.noteSynthetic(synthetic, e.uuid)
        continue
      }
      if (e.type !== 'attachment') continue
      const attachment = e.attachment as { type?: string; cliPrefix?: string } | undefined
      if (attachment?.type === 'prompt_snapshot') {
        if (attachment.cliPrefix && !this.prefixNoted) {
          this.prefixNoted = true
          this.injections.push(`Claude Code system prompt prefix: ${attachment.cliPrefix}`)
        }
        continue
      }
      // ADF's own content, already in the loop: dynamic instructions (hook
      // context) and user messages folded into a running turn.
      if (attachment?.type === 'hook_additional_context' || attachment?.type === 'queued_command') continue
      const rendered = (e.rendered as Array<{ content?: unknown }> | undefined)
        ?.map((r) => (typeof r.content === 'string' ? r.content : ''))
        .filter(Boolean)
        .join('\n')
      if (rendered) this.injections.push(rendered)
    }
  }

  /**
   * An assistant message Claude Code wrote itself (e.g. "No response
   * requested." closing an unanswered prompt on resume). It is model input,
   * not a reply; it may arrive from both the SDK stream and the transcript.
   */
  private noteSynthetic(m: SyntheticAssistant, uuid: unknown): void {
    const key = m.id ?? (typeof uuid === 'string' ? uuid : undefined)
    if (key) {
      if (this.syntheticNoted.has(key)) return
      this.syntheticNoted.add(key)
    }
    const stop = m.stopReason ? `, stop_reason ${m.stopReason}` : ''
    this.injections.push(`Synthetic assistant message added by Claude Code (not a model reply; model ${SYNTHETIC_MODEL}${stop}): ${m.text || '(no text)'}`)
  }

  /** Note input ADF itself had to add (e.g. the cold-start "Continue."). */
  noteInjection(text: string): void {
    this.injections.push(text)
  }

  // --- tool bridge -----------------------------------------------------------

  private onToolCall(toolUseId: string): Promise<CallToolResult> {
    const result = this.ready.get(toolUseId)
    if (result) {
      this.ready.delete(toolUseId)
      return Promise.resolve(result)
    }
    if (this.state === 'closed') {
      return Promise.resolve({ content: [{ type: 'text', text: 'Cancelled.' }], isError: true })
    }
    const parked = new Promise<CallToolResult>((resolve) => { this.parked.set(toolUseId, resolve) })
    // Claude Code calls a tool when its block ends; if it calls one from the
    // held response, it is waiting on ADF and nothing else will come.
    if (this.held && this.callsParked(this.held)) this.acceptHeld()
    return parked
  }

  private callsParked(msg: MessageBuilder): boolean {
    return msg.toolUseIds().some((id) => this.parked.has(id))
  }

  /** Claude Code kept the held response: it is the reply. */
  private acceptHeld(): void {
    const held = this.held
    if (!held) return
    logger.info('[ClaudeSubscription] message_stop without a stop reason; kept as the reply', { category: 'Provider' })
    this.complete(held)
  }

  /** Tool calls ADF must answer before this session can continue. */
  get pendingToolIds(): string[] {
    return this.deliveredToolIds
  }

  get isIdle(): boolean { return this.state === 'idle' }
  get isAwaitingTools(): boolean { return this.state === 'awaiting_tools' }
  get isClosed(): boolean { return this.state === 'closed' }
  get idleForMs(): number { return Date.now() - this.lastUsed }

  /**
   * Per-call instructions (ADF's dynamic instructions). The other providers
   * send them as a trailing message on every call; a live session keeps what
   * it was sent, so they are delivered when they differ from the previous
   * call's — including when they return after a call without them.
   */
  private setContext(context: string | undefined): void {
    const fresh = context && context !== this.lastCallContext ? context : undefined
    this.lastCallContext = context
    const parts = [this.pendingContext, fresh].filter(Boolean)
    this.pendingContext = parts.length > 0 ? parts.join('\n\n') : undefined
  }

  private takeContext(): string | undefined {
    const ctx = this.pendingContext
    this.pendingContext = undefined
    return ctx
  }

  // --- driving a turn --------------------------------------------------------

  /** Start the next model request with a new user message. */
  async sendUser(content: ApiBlock[], context: string | undefined, callbacks: TurnCallbacks, signal?: AbortSignal): Promise<TurnResult> {
    if (this.state === 'running') await new Promise<void>((r) => this.idleWaiters.push(r))
    if (this.state !== 'idle') throw this.failure ?? new ClaudeProviderError('Claude Code session is not ready.')
    this.setContext(context)
    const ctx = this.takeContext()
    const blocks = ctx ? [...content, { type: 'text' as const, text: ctx }] : content
    this.state = 'running'
    const wait = this.awaitTurn(callbacks, signal)
    this.input.push({ type: 'user', message: { role: 'user', content: blocks as never }, parent_tool_use_id: null })
    return wait
  }

  /**
   * Hand ADF's tool results back. `followUp` is content that arrived alongside
   * them (owner messages, notices, their images); it reaches the model with
   * the batch.
   */
  sendToolResults(results: Map<string, ToolOutcome>, context: string | undefined, followUp: ApiBlock[], callbacks: TurnCallbacks, signal?: AbortSignal): Promise<TurnResult> {
    if (this.state !== 'awaiting_tools') throw new ClaudeProviderError('Claude Code session is not waiting for tool results.')
    this.setContext(context)
    this.state = 'running'
    const wait = this.awaitTurn(callbacks, signal)
    this.deliveredToolIds = []
    // Messages that arrived while the tools ran go in as a real user message,
    // which Claude Code folds into the turn right after this tool batch.
    if (followUp.length > 0) {
      this.input.push({ type: 'user', message: { role: 'user', content: followUp as never }, parent_tool_use_id: null, priority: 'next' })
    }
    for (const [id, outcome] of results) {
      const result = toCallToolResult(outcome)
      const resolve = this.parked.get(id)
      if (resolve) {
        this.parked.delete(id)
        resolve(result)
      } else {
        this.ready.set(id, result)
      }
    }
    return wait
  }

  private awaitTurn(callbacks: TurnCallbacks, signal?: AbortSignal): Promise<TurnResult> {
    if (this.failure) return Promise.reject(this.failure)
    this.lastUsed = Date.now()
    this.silence.refresh()
    return new Promise<TurnResult>((resolve, reject) => {
      const onAbort = () => {
        this.close('aborted')
        reject(Object.assign(new Error('Request aborted'), { name: 'AbortError' }))
      }
      const done = () => signal?.removeEventListener('abort', onAbort)
      this.waiter = {
        callbacks,
        resolve: (r) => { done(); resolve(r) },
        reject: (e) => { done(); reject(e) },
      }
      if (signal?.aborted) return onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  // --- event pump ------------------------------------------------------------

  private async pump(): Promise<void> {
    try {
      for await (const msg of this.query) {
        this.silence.refresh()
        this.handle(msg)
      }
      this.fail(new ClaudeProviderError('Claude Code exited unexpectedly.', 500), 'exited')
    } catch (err) {
      this.fail(new ClaudeProviderError(`Claude Code failed: ${err instanceof Error ? err.message : String(err)}`, 500), 'crashed')
    }
    void this.cleanup()
  }

  private handle(msg: SDKMessage): void {
    switch (msg.type) {
      case 'stream_event':
        if (msg.parent_tool_use_id === null) {
          // `abandoned_blocks`: see the message_stop gate.
          this.handleStreamEvent(msg.event as unknown as StreamEvent, 'abandoned_blocks' in msg)
        }
        return
      case 'assistant': {
        if (msg.parent_tool_use_id !== null) return
        // Claude Code reports API failures (auth, limits, overload) as a
        // synthetic assistant message carrying `error`.
        if (msg.error) {
          const text = (msg.message.content as Array<{ type: string; text?: string }>)
            .map((b) => (b.type === 'text' ? b.text ?? '' : ''))
            .join(' ')
            .trim()
          this.apiError = `${msg.error}: ${text || 'request failed'}`
          return
        }
        // Claude Code's own filler (no request was made): context, not a reply.
        const synthetic = syntheticAssistant(msg.message)
        if (synthetic) {
          this.noteSynthetic(synthetic, msg.uuid)
          return
        }
        // A response that never streamed (Claude Code's non-streaming
        // fallback) arrives only as a whole message.
        const message = msg.message as unknown as { id: string; content: unknown[]; stop_reason?: string | null; usage?: Partial<RawUsage> }
        if (message.stop_reason && !this.streamedIds.has(message.id) && this.builder?.id !== message.id) {
          this.complete(MessageBuilder.fromMessage(message))
        }
        return
      }
      case 'system':
        // The API's usage.thinking_tokens undercounts summarized thinking
        // (often 0); Claude Code's running estimate tracks the real length.
        if (msg.subtype === 'thinking_tokens' && this.builder) {
          this.builder.thinkingEstimate = Math.max(this.builder.thinkingEstimate, msg.estimated_tokens)
        }
        return
      case 'rate_limit_event':
        this.rateLimit = msg.rate_limit_info
        // Each event reports one window; the service merges them by type. Never throws.
        recordSubscriptionUsage('claude-subscription', () => fromClaudeRateLimit(msg.rate_limit_info, Date.now()))
        return
      case 'result': {
        const errorText = msg.subtype === 'success' ? (msg.is_error ? msg.result : null) : msg.errors.join('; ')
        // The turn ended cleanly after a held response: Claude Code kept it.
        // (An API error reported earlier in the turn belongs to a request
        // Claude Code then retried.) On an error result the held response is
        // dropped and the turn fails below.
        if (!errorText) this.acceptHeld()
        const failure = errorText || this.apiError
          ? this.toError(this.apiError ?? errorText ?? 'Claude request failed')
          : this.waiter
            // The turn ended without a response ADF could take.
            ? new ClaudeProviderError('Claude Code ended the turn without a response.', 500)
            : null
        this.apiError = null
        if (failure) {
          // Claude Code has already recorded the failed turn; a retry on this
          // session would repeat the prompt. Start over from ADF's history.
          this.fail(failure)
          return
        }
        this.state = 'idle'
        for (const w of this.idleWaiters.splice(0)) w()
        return
      }
      default:
        return
    }
  }

  private handleStreamEvent(e: StreamEvent, abandoned: boolean): void {
    const cb = this.waiter?.callbacks
    switch (e.type) {
      case 'message_start': {
        // A new request after a held response: Claude Code is retrying, so
        // the held response was cut short (see message_stop).
        if (this.held) {
          this.fail(new ClaudeProviderError('Claude Code lost the response partway through.', 500))
          return
        }
        this.builder = new MessageBuilder()
        this.builder.id = e.message.id
        const u = e.message.usage ?? {}
        this.builder.usage.input = u.input_tokens ?? 0
        this.builder.usage.cacheRead = u.cache_read_input_tokens ?? 0
        this.builder.usage.cacheWrite = u.cache_creation_input_tokens ?? 0
        return
      }
      case 'content_block_start': {
        const b = e.content_block
        if (!this.builder) return
        this.builder.blocks[e.index] = {
          type: b.type,
          text: b.type === 'text' ? b.text ?? '' : b.type === 'thinking' ? b.thinking ?? '' : '',
          id: b.id,
          name: b.name,
          json: '',
        }
        if (b.type === 'tool_use' && b.name) cb?.onToolCallStart?.(fromClaudeToolName(b.name, this.aliases))
        return
      }
      case 'content_block_delta': {
        const block = this.builder?.blocks[e.index]
        if (!block) return
        const d = e.delta
        if (d.type === 'text_delta' && d.text) {
          block.text += d.text
          cb?.onTextDelta?.(d.text)
        } else if (d.type === 'thinking_delta' && d.thinking) {
          block.text += d.thinking
          cb?.onThinkingDelta?.(d.thinking)
        } else if (d.type === 'input_json_delta' && d.partial_json) {
          block.json += d.partial_json
          if (block.type === 'tool_use') cb?.onToolCallDelta?.(d.partial_json)
        }
        return
      }
      case 'message_delta':
        if (!this.builder) return
        if (e.delta?.stop_reason) this.builder.stopReason = e.delta.stop_reason
        if (e.usage) {
          if (typeof e.usage.output_tokens === 'number') this.builder.usage.output = e.usage.output_tokens
          const thinking = e.usage.output_tokens_details?.thinking_tokens
          if (typeof thinking === 'number') this.builder.usage.reasoning = thinking
          if (typeof e.usage.input_tokens === 'number') this.builder.usage.input = e.usage.input_tokens
          if (typeof e.usage.cache_read_input_tokens === 'number') this.builder.usage.cacheRead = e.usage.cache_read_input_tokens
          if (typeof e.usage.cache_creation_input_tokens === 'number') this.builder.usage.cacheWrite = e.usage.cache_creation_input_tokens
        }
        return
      case 'message_stop': {
        const message = this.builder
        if (!message) return
        this.builder = null
        this.streamedIds.add(message.id)
        // `abandoned_blocks` marks a message_stop Claude Code made up after the
        // API's stream failed, stalled or ended early: what streamed is a
        // partial it may already have run tools from. The field is
        // undocumented (not in the SDK types). It was seen on Claude Code
        // 2.1.309, 2.1.322 and 2.1.335 and is absent on 2.1.248. Fail now:
        // closing answers the tool calls Claude Code waits on, and the retry
        // starts from ADF's own history.
        if (abandoned) {
          this.fail(new ClaudeProviderError('Claude Code lost the response partway through.', 500))
          return
        }
        if (message.stopReason) {
          this.complete(message)
          return
        }
        // No stop reason and no marker (always so on 2.1.248): a clean finish
        // without a message_delta, or a cut-off. Hold it, so nothing from it
        // reaches ADF, and let Claude Code's next move decide. A new
        // message_start means it is retrying (fail). A clean result means it
        // kept the response (complete). So does calling a tool from it: it
        // then waits on ADF, and no further event comes. If a later version
        // drops the marker, a cut-off whose tool call Claude Code already made
        // would be taken as the reply, without any error.
        this.held = message
        if (this.callsParked(message)) this.acceptHeld()
        return
      }
      default:
        return
    }
  }

  /**
   * Hand a completed model response to the waiting createMessage(). Tool-use
   * responses are delivered at once: Claude Code may call the tool handlers
   * one at a time, so waiting for every call first would deadlock.
   */
  private complete(msg: MessageBuilder): void {
    // Whatever ADF takes as the reply ends a hold, including a whole message
    // (the non-streaming fallback) that follows a held stop.
    this.held = null
    const w = this.waiter
    if (!w) return
    this.waiter = null
    this.lastUsed = Date.now()

    const toolIds = msg.toolUseIds()
    const stop = msg.stopReason
    const isToolUse = stop === 'tool_use' && toolIds.length > 0
    if (isToolUse) {
      this.state = 'awaiting_tools'
      this.deliveredToolIds = toolIds
      this.ready.clear()
    }
    w.resolve({
      messageId: msg.id,
      content: msg.toContent(this.aliases),
      stopReason: isToolUse ? 'tool_use'
        : stop === 'max_tokens' || stop === 'model_context_window_exceeded' ? 'max_tokens'
          : stop === 'stop_sequence' ? 'stop_sequence' : 'end_turn',
      usage: { ...msg.usage, reasoning: msg.reasoningTokens() },
      ...(this.rateLimit ? { rateLimit: this.rateLimit } : {}),
      injections: this.injections.splice(0),
    })
    // A truncated or refused response makes Claude Code act on its own
    // (continue, retry, fall back); the session can no longer mirror ADF.
    if (stop === 'max_tokens' || stop === 'model_context_window_exceeded' || stop === 'refusal') this.close('truncated or refused')
  }

  private toError(raw: string): ClaudeProviderError {
    const [kind] = raw.split(':', 1)
    const detail = raw.slice(kind.length + 1).trim() || raw
    switch (kind) {
      case 'authentication_failed':
      case 'oauth_org_not_allowed':
      case 'cloud_credential_error':
        return new ClaudeProviderError(`Claude sign-in is not valid (${detail}). Sign in with Claude again.`, 401)
      case 'account_on_hold':
      case 'verification_required':
        return new ClaudeProviderError(`Claude account needs attention (${detail}). Check your account at claude.ai, then sign in with Claude again.`, 403)
      case 'billing_error':
        return new ClaudeProviderError(`Claude plan billing problem: ${detail}`, 402)
      case 'rate_limit': {
        const resetsAt = this.rateLimit?.status === 'rejected' ? this.rateLimit.resetsAt : undefined
        const retryAfter = resetsAt && resetsAt * 1000 > Date.now() ? Math.round(resetsAt - Date.now() / 1000) : undefined
        return new ClaudeProviderError(`Claude plan usage limit reached: ${detail}`, 429, retryAfter ? { 'retry-after': String(retryAfter) } : undefined)
      }
      case 'overloaded':
        return new ClaudeProviderError(`Claude is overloaded: ${detail}`, 529)
      case 'server_error':
        return new ClaudeProviderError(`Claude server error: ${detail}`, 500)
      case 'invalid_request':
      case 'model_not_found':
      case 'max_output_tokens':
        return new ClaudeProviderError(`Claude rejected the request: ${detail}`, 400)
      default:
        return new ClaudeProviderError(raw, 500)
    }
  }

  private fail(err: ClaudeProviderError, reason: CloseReason = `failed (status ${err.status ?? 500})`): void {
    if (this.state === 'closed') return
    this.failure = err
    this.close(reason)
  }

  /** End the session once Claude Code has ended its turn: its rate limit report can follow the answer. */
  finish(): void {
    if (this.state === 'running') this.idleWaiters.push(() => this.close('finished'))
    else this.close('finished')
  }

  close(reason: CloseReason): void {
    if (this.state === 'closed') return
    const was = this.state
    this.state = 'closed'
    this.held = null
    logger.info(`[ClaudeSubscription] Claude Code session closed: ${reason} (was ${was})`, { category: 'Provider' })
    clearTimeout(this.silence)
    this.failure ??= new ClaudeProviderError('Claude Code session closed.')
    for (const resolve of this.parked.values()) {
      resolve({ content: [{ type: 'text', text: 'Cancelled.' }], isError: true })
    }
    this.parked.clear()
    this.ready.clear()
    this.input.end()
    try { this.query?.close() } catch { /* already gone */ }
    if (this.waiter) {
      const w = this.waiter
      this.waiter = null
      w.reject(this.failure)
    }
    for (const w of this.idleWaiters.splice(0)) w()
  }

  /** Runs after the Claude Code process has exited (end of pump). */
  private async cleanup(): Promise<void> {
    try { await rm(this.cwd, { recursive: true, force: true }) } catch { /* best effort */ }
    // Claude Code keys its project folder by the sanitized cwd, which ends in
    // this session's unique directory name.
    const tag = basename(this.cwd)
    try {
      for (const dir of await readdir(projectsDir())) {
        if (dir.endsWith(tag)) await rm(join(projectsDir(), dir), { recursive: true, force: true })
      }
    } catch { /* best effort */ }
  }
}

/** Raw Anthropic stream event (the fields the session reads). */
type StreamEvent =
  | { type: 'message_start'; message: { id: string; usage?: Partial<RawUsage> } }
  | { type: 'content_block_start'; index: number; content_block: { type: string; text?: string; thinking?: string; id?: string; name?: string } }
  | { type: 'content_block_delta'; index: number; delta: { type: string; text?: string; thinking?: string; partial_json?: string } }
  | { type: 'content_block_stop'; index: number }
  | { type: 'message_delta'; delta?: { stop_reason?: string | null }; usage?: Partial<RawUsage> & { output_tokens_details?: { thinking_tokens?: number } } }
  | { type: 'message_stop' }
  | { type: 'ping' }

interface RawUsage {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
}

const MODELS_TTL_MS = 10 * 60_000
/** The last list Claude Code gave; a failed probe leaves it in place. */
let modelsCache: { at: number; list: SupportedModels } | null = null
let modelsProbe: Promise<SupportedModels> | null = null

/** Plan model ids, with the reasoning levels Claude Code reports for each. */
export interface SupportedModels {
  models: string[]
  /** Only models Claude Code gave levels for. */
  reasoning: Record<string, ReasoningLevels>
}

/**
 * Models the signed-in plan offers, per Claude Code. Cached for
 * MODELS_TTL_MS unless `refresh`; a probe in flight is shared, refresh or not.
 */
export function listSupportedModels(opts: { refresh?: boolean } = {}): Promise<SupportedModels> {
  if (modelsProbe) return modelsProbe
  if (!opts.refresh && modelsCache && Date.now() - modelsCache.at < MODELS_TTL_MS) return Promise.resolve(modelsCache.list)
  const probe = fetchSupportedModels()
  modelsProbe = probe
  probe.then(
    (list) => { if (modelsProbe === probe) modelsCache = { at: Date.now(), list } },
    () => {},
  ).finally(() => { if (modelsProbe === probe) modelsProbe = null })
  return probe
}

/** The last list Claude Code gave this process, however old. */
export function lastSupportedModels(): SupportedModels | undefined {
  return modelsCache?.list
}

async function fetchSupportedModels(): Promise<SupportedModels> {
  const [{ query }, install] = await Promise.all([loadSdk(), requireClaudeCode()])
  const input = new InputQueue()
  const cwd = join(SESSION_ROOT, randomUUID())
  await mkdir(cwd, { recursive: true })
  const q = query({
    prompt: input,
    options: {
      pathToClaudeCodeExecutable: install.path,
      tools: [],
      settingSources: [],
      strictMcpConfig: true,
      skills: [],
      plugins: [],
      persistSession: false,
      cwd,
      // Nonessential traffic stays on here: Claude Code learns which models the
      // plan offers from remote config, and without it lists only its built-ins.
      env: claudeCodeEnv({ DISABLE_AUTOUPDATER: '1' }),
    },
  })
  try {
    const models = await Promise.race([
      q.supportedModels(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Claude Code did not list models in time.')), 30_000)),
    ])
    const list: SupportedModels = { models: [], reasoning: {} }
    for (const m of models) {
      const id = m.resolvedModel ?? m.value
      if (!id.startsWith('claude-') || list.models.includes(id)) continue
      list.models.push(id)
      if (m.supportedEffortLevels) list.reasoning[id] = { levels: [...m.supportedEffortLevels] }
    }
    return list
  } finally {
    input.end()
    q.close()
    setTimeout(() => { void rm(cwd, { recursive: true, force: true }).catch(() => {}) }, 2_000)
  }
}

/** Drop cached model lists (sign-in changed). */
export function invalidateSupportedModels(): void {
  modelsCache = null
  modelsProbe = null
}
