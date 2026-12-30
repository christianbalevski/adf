import type { generateText, LanguageModel, ToolSet } from 'ai'
import { randomUUID } from 'node:crypto'
import type { LLMProvider, CreateMessageOptions } from './provider.interface'
import { parseToolInput } from './tool-input'
import type { LLMResponse, ContentBlock, LLMMessage, ReasoningStyle } from '../../shared/types/provider.types'
import type { ToolProviderFormat } from '../../shared/types/tool.types'
import type { ProviderType } from '../../shared/constants/adf-defaults'
import { LocalModelsError } from '../local-models/contract'
import { isContextOverflow } from './context-overflow'
import { getTokenCounterService } from '../services/token-counter.service'
import { logger } from '../utils/logger'
import { withPromptCacheBreakpoints, type PromptCacheProvider } from './prompt-cache'
import { connectorMedia, type MediaSupport } from './media-capabilities'
import { reasoningLevelHeaders } from './openai-reasoning-level'
import { takesAdaptiveThinking } from './reasoning-levels'
import { aiSdk } from './sdk'

/** Extract a human-readable message from any thrown error shape. */
function extractErrorMessage(error: unknown): string {
  if (error && typeof error === 'object') {
    const obj = error as Record<string, unknown>
    // AI SDK APICallError: `message` is often just the HTTP status text
    // ("Forbidden") while the actionable text (e.g. "You have run out of
    // credits…") lives in `responseBody`. Prefer the body detail and prefix
    // the status code so classification and the UI both see the real reason.
    const status = typeof obj.statusCode === 'number' ? obj.statusCode
      : typeof obj.status === 'number' ? obj.status : null
    const body = typeof obj.responseBody === 'string' ? obj.responseBody : ''
    let detail = ''
    if (body) {
      try {
        const parsed = JSON.parse(body) as Record<string, unknown>
        const inner = parsed.error
        detail = typeof inner === 'string' ? inner
          : (inner && typeof inner === 'object' && typeof (inner as Record<string, unknown>).message === 'string')
            ? (inner as Record<string, unknown>).message as string
            : typeof parsed.message === 'string' ? parsed.message
              : body
      } catch { detail = body }
    }
    const base = typeof obj.message === 'string' ? obj.message : ''
    if (status !== null || detail) {
      const head = [status !== null ? String(status) : '', base].filter(Boolean).join(' ')
      const full = detail && detail !== base ? (head ? `${head}: ${detail}` : detail) : head
      if (full) return full.slice(0, 2000)
    }
    if (base) return base
    if (typeof obj.error === 'string') return obj.error
    try { return JSON.stringify(error) } catch { /* fall through */ }
  }
  if (typeof error === 'string') return error
  return String(error)
}

const ENRICHED_PROVIDER_ERROR = Symbol('adf.enrichedProviderError')

/**
 * Wrap a provider error in a plain Error carrying the full readable message
 * (status + response body) plus the metadata fields the executor's error
 * classification (isAuthError / isTransientProviderError) and the UI error
 * inspector rely on. AI SDK error classes don't survive re-throw boundaries
 * reliably, so the fields are copied onto the wrapper. Idempotent.
 */
/** The local provider's own error when the SDK wrapped it, as it does with one in the middle of an answer. */
function localModelsErrorIn(error: unknown): unknown {
  let current = error
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    if (current instanceof LocalModelsError || isContextOverflow(current)) return current
    current = current.cause
  }
  return undefined
}

export function toProviderError(error: unknown): Error {
  if (error && typeof error === 'object' && (error as Record<PropertyKey, unknown>)[ENRICHED_PROVIDER_ERROR]) {
    return error as Error
  }
  error = localModelsErrorIn(error) ?? error
  const enriched = new Error(extractErrorMessage(error))
  if (error && typeof error === 'object') {
    // AI SDK RetryError (thrown after maxRetries is exhausted) buries the
    // meaningful failure — status code, Retry-After headers — in its LAST
    // inner error, carrying none of it at the top level. Without unwrapping,
    // a rate-limited 429 whose statusText is the whole message ("Too Many
    // Requests") classifies as a structural fault and bricks the agent.
    let source = error as Record<string, unknown>
    const inner = (error as { errors?: unknown[] }).errors
    if ((error as Error).name === 'AI_RetryError' && Array.isArray(inner) && inner.length > 0) {
      const last = inner[inner.length - 1]
      if (last && typeof last === 'object') source = last as Record<string, unknown>
    }
    // responseHeaders carries Retry-After, which the executor's auto-recovery
    // backoff honors when scheduling a retry.
    // `cause` rides along because undici nests the real reason there:
    // `TypeError: terminated` ← `SocketError: other side closed (UND_ERR_SOCKET)`.
    // Dropping it left the executor's classifier with a bare, unrecognizable
    // message and the agent bricked in `error` state.
    for (const key of ['statusCode', 'status', 'code', 'url', 'responseBody', 'isRetryable', 'responseHeaders', 'cause']) {
      if (source[key] !== undefined) (enriched as unknown as Record<string, unknown>)[key] = source[key]
    }
    // The executor's classifier checks error names (AI_RetryError etc.) —
    // a wrapper named plain 'Error' would make those checks dead code.
    if (error instanceof Error && error.name && error.name !== 'Error') enriched.name = error.name
    if (error instanceof Error && error.stack) enriched.stack = error.stack
  }
  ;(enriched as unknown as Record<PropertyKey, unknown>)[ENRICHED_PROVIDER_ERROR] = true
  return enriched
}

/**
 * Levels are sent unchecked, so a rejection about one should say which level
 * went out and where to change it. Applies to provider 4xx responses and to
 * the AI SDK's own provider-option check, when either mentions reasoning/effort.
 */
export function noteReasoningLevel(error: Error, level: string | undefined): Error {
  if (!level || error.message.includes('reasoning level "')) return error
  const e = error as Error & { statusCode?: unknown; status?: unknown; cause?: unknown }
  const causeStatus = (e.cause as { status?: unknown } | undefined)?.status
  const status = typeof e.statusCode === 'number' ? e.statusCode : typeof e.status === 'number' ? e.status : typeof causeStatus === 'number' ? causeStatus : 0
  const rejected = (status >= 400 && status < 500) || e.name === 'AI_InvalidArgumentError'
  const cause = e.cause instanceof Error ? e.cause.message : ''
  if (!rejected || !/reasoning|effort/i.test(`${e.message} ${cause}`)) return error
  e.message += ` (reasoning level "${level}" sent as stored; pick one of the model's own levels in the agent's Reasoning setting)`
  return error
}

// ---------------------------------------------------------------------------
// Reasoning normalization: map the provider-agnostic ReasoningConfig onto each
// provider's native shape based on the configured reasoningStyle.
// ---------------------------------------------------------------------------

/** Fraction of the request's max tokens given to a budget nobody set. */
const DEFAULT_BUDGET_RATIO = 0.5
const ANTHROPIC_MIN_BUDGET = 1024
const ANTHROPIC_MAX_BUDGET = 128_000

/** ReasoningStyle, plus llama.cpp's own body fields (the built-in local provider). */
export type RequestReasoningStyle = ReasoningStyle | 'llama'

interface ReasoningPlan {
  /** providerOptions fragment to merge into the request (namespaced by provider). */
  providerOptions?: Record<string, Record<string, unknown>>
  /** The stored reasoning level, when it went out as is (named in rejections). */
  level?: string
  /** Call headers the mapping needs (the OpenAI level carrier). */
  headers?: Record<string, string>
}

/** The local provider's SDK instance name, which is its providerOptions key. */
export const LLAMA_OPTIONS_KEY = 'local'
const LLAMA_REASONING_OFF: ReasoningPlan = { providerOptions: { [LLAMA_OPTIONS_KEY]: { chat_template_kwargs: { enable_thinking: false } } } }

/**
 * Resolve the effective reasoning request from CreateMessageOptions, honoring the
 * legacy `thinkingBudget` field, then map it to the provider's native options.
 */
export function planReasoning(
  style: RequestReasoningStyle | undefined,
  options: CreateMessageOptions,
  requestMaxTokens?: number,
  modelId = '',
): ReasoningPlan | null {
  const r = options.reasoning
  const legacyBudget = options.thinkingBudget && options.thinkingBudget > 0 ? options.thinkingBudget : undefined
  const explicitlyOff = r?.enabled === false
  const reasoningOn =
    !explicitlyOff && (r?.enabled === true || !!r?.effort || r?.max_tokens != null || legacyBudget != null)
  if (!reasoningOn) {
    // Reasoning is off (explicitly disabled, or unset). Many OpenRouter thinking
    // models reason by DEFAULT, so omitting the field isn't enough to actually
    // turn it off — send an explicit `enabled:false`. Some endpoints (e.g.
    // kimi-k2.7-code) mandate reasoning and 400 on this; the provider catches
    // that error, learns the model is mandatory, and retries WITHOUT the disable
    // so the (unavoidable) reasoning is produced and DISPLAYED — never hidden
    // (No Secrets). Anthropic doesn't think unless enabled; OpenAI's effort:'none'
    // is only valid on select models — so we only send this for OpenRouter.
    if (style === 'openrouter') {
      return { providerOptions: { openrouter: { reasoning: { enabled: false } } } }
    }
    // Most local reasoning models think by default too. A template without the
    // switch ignores it.
    if (style === 'llama') return LLAMA_REASONING_OFF
    return null
  }

  const maxTokens = r?.max_tokens ?? legacyBudget
  const effort = r?.effort
  const exclude = r?.exclude
  if (maxTokens != null && (style === 'openai' || style === 'xai')) {
    throw new Error('This provider takes a reasoning level, not a token budget. Clear the reasoning budget in the agent\'s Reasoning setting and pick a level.')
  }

  switch (style) {
    case 'anthropic': {
      // A level goes out as Anthropic's own effort. Adaptive thinking exists
      // from Claude 4.6; older models think on a budget. A stored budget keeps
      // budget thinking on any model.
      const adaptive = takesAdaptiveThinking(modelId)
      if (effort && maxTokens == null && adaptive) {
        // Summarized: Opus 4.7+ otherwise return empty thinking text (No Secrets).
        const thinking = { type: 'adaptive', display: exclude ? 'omitted' : 'summarized' }
        return { providerOptions: { anthropic: { thinking, effort } }, level: effort }
      }
      const thinking = { type: 'enabled', budgetTokens: anthropicBudget(maxTokens, requestMaxTokens) }
      if (!effort) return { providerOptions: { anthropic: { thinking } } }
      return { providerOptions: { anthropic: { thinking, effort } }, level: effort }
    }
    case 'openrouter': {
      const reasoning: Record<string, unknown> = {}
      if (maxTokens != null) reasoning.max_tokens = maxTokens
      else if (effort) reasoning.effort = effort
      else reasoning.enabled = true
      if (exclude) reasoning.exclude = true
      const level = maxTokens == null ? effort : undefined
      return { providerOptions: { openrouter: { reasoning } }, ...(level ? { level } : {}) }
    }
    case 'llama': {
      // A budget of 0 leaves the thinking in the reply text, so level "none" turns it off instead.
      if (effort === 'none') return LLAMA_REASONING_OFF
      const local: Record<string, unknown> = { chat_template_kwargs: { enable_thinking: true } }
      if (maxTokens != null) local.thinking_budget_tokens = maxTokens
      if (effort) local.reasoningEffort = effort
      return { providerOptions: { [LLAMA_OPTIONS_KEY]: local }, ...(effort ? { level: effort } : {}) }
    }
    case 'xai': {
      // xAI chat completions take reasoning_effort only — no summary control.
      // The provider is an openai-compatible instance named 'xai', so options
      // must land under providerOptions.xai. Without a level the model uses
      // its own default.
      if (!effort) return null
      return { providerOptions: { xai: { reasoningEffort: effort } }, level: effort }
    }
    case 'openai': {
      // Without a level the model uses its own default. The Responses API only returns a visible reasoning trace
      // when a summary is requested; default to 'auto' so reasoning isn't
      // billed-but-invisible. The AI SDK maps reasoningEffort/reasoningSummary →
      // request `reasoning: {effort, summary}`.
      // The AI SDK drops levels missing from its own model table, so the
      // stored level also rides on a private header the provider's fetch
      // writes into the body (see openai-reasoning-level.ts).
      const openai: Record<string, unknown> = { reasoningSummary: r?.summary ?? 'auto' }
      if (!effort) return { providerOptions: { openai } }
      openai.reasoningEffort = effort
      return { providerOptions: { openai }, level: effort, headers: reasoningLevelHeaders(effort) }
    }
    default:
      // 'none' / unknown: leave reasoning to the existing provider_params path.
      return null
  }
}

function anthropicBudget(maxTokens?: number, requestMaxTokens?: number): number {
  let budget: number
  if (maxTokens != null) {
    budget = maxTokens
  } else {
    const base = requestMaxTokens && requestMaxTokens > 0 ? requestMaxTokens : 16_000
    budget = Math.floor(base * DEFAULT_BUDGET_RATIO)
  }
  return Math.max(Math.min(budget, ANTHROPIC_MAX_BUDGET), ANTHROPIC_MIN_BUDGET)
}

/**
 * OpenRouter model ids known to mandate reasoning (they 400 on `enabled:false`).
 * Learned at runtime so we stop sending the disable after the first rejection,
 * and persisted across sessions so a given model fails at most once, ever.
 */
const mandatoryReasoningModels = new Set<string>()
let onMandatoryReasoningLearned: ((modelId: string) => void) | undefined

/** Seed the known-mandatory set from persisted storage (called once at startup). */
export function seedMandatoryReasoningModels(ids: readonly string[]): void {
  for (const id of ids) mandatoryReasoningModels.add(id)
}

/** Register a callback invoked when a *new* mandatory-reasoning model is learned. */
export function setMandatoryReasoningPersister(fn: (modelId: string) => void): void {
  onMandatoryReasoningLearned = fn
}

/** Record a model as mandatory-reasoning, firing the persister only on first learn. */
function rememberMandatoryReasoningModel(modelId: string): void {
  if (mandatoryReasoningModels.has(modelId)) return
  mandatoryReasoningModels.add(modelId)
  try { onMandatoryReasoningLearned?.(modelId) } catch { /* persistence is best-effort */ }
}

/** True if an error is OpenRouter's "reasoning is mandatory / cannot be disabled" 400. */
function isReasoningMandatoryError(error: unknown): boolean {
  const msg = extractErrorMessage(error).toLowerCase()
  return msg.includes('reasoning is mandatory') || (msg.includes('reasoning') && msg.includes('cannot be disabled'))
}

/**
 * Remove an OpenRouter reasoning *disable* (`{ enabled: false }`) from call
 * settings. Used both proactively (known-mandatory models) and on retry after a
 * mandatory-reasoning 400. Returns true if it removed one. Leaves effort/other
 * reasoning requests untouched.
 */
function dropOpenrouterReasoningDisable(callSettings: Record<string, unknown>): boolean {
  const po = callSettings.providerOptions as Record<string, { reasoning?: { enabled?: boolean } }> | undefined
  const reasoning = po?.openrouter?.reasoning
  if (reasoning && reasoning.enabled === false) {
    delete po!.openrouter.reasoning
    return true
  }
  return false
}

/**
 * Codex "experimental" reasoning summaries (gpt-5.6 family) ship each summary
 * section as "**Headline**\n\n<!-- -->" — the body is an empty HTML comment
 * placeholder the backend never fills. Strip the placeholders so the visible
 * trace reads as headlines instead of leaking "<!-- -->" into the UI.
 */
export function sanitizeReasoningText(text: string): string {
  return text
    .replace(/[ \t]*<!--\s*-->[ \t]*/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Streaming counterpart of sanitizeReasoningText. The "<!-- -->" placeholder
 * can be split across deltas (observed: "...<!--" then " -->"), so a possible
 * partial marker is held back until the next chunk resolves it.
 */
export function createReasoningDeltaSanitizer(): { push: (delta: string) => string; flush: () => string } {
  let held = ''
  const stripComplete = (s: string): string => s.replace(/[ \t]*<!--\s*-->[ \t]*/g, '')
  return {
    push(delta: string): string {
      let s = held + delta
      held = ''
      const partial = s.match(/(?:<!--[\s-]*|<!?-?)$/)
      if (partial) {
        held = partial[0]
        s = s.slice(0, s.length - partial[0].length)
      }
      return stripComplete(s)
    },
    flush(): string {
      const s = stripComplete(held)
      held = ''
      return s
    }
  }
}

/**
 * An encrypted reasoning item of a stateless (store:false) Responses reply,
 * in OpenRouter's reasoning_details shape. Its own `format` keeps OpenRouter
 * and other readers from taking it for theirs. `source` names the provider
 * and model that made it: no other can decrypt it.
 */
interface EncryptedReasoningDetail {
  type: 'reasoning.encrypted'
  data: string
  format: typeof STATELESS_REASONING_FORMAT
  source: string
}

const STATELESS_REASONING_FORMAT = 'adf-openai-responses-v1'

function isEncryptedReasoningDetail(detail: unknown): detail is EncryptedReasoningDetail {
  return (detail as EncryptedReasoningDetail | null)?.format === STATELESS_REASONING_FORMAT
}

/**
 * Reasoning to keep on the thinking block for the next request: OpenRouter's
 * reasoning_details when the agent preserves reasoning, and always the
 * encrypted items of a stateless (store:false) Responses reply. Without those
 * the model reasons from scratch at every step of a tool loop.
 */
function responseReasoningDetails(
  reasoning: ReasoningPart[] | undefined,
  providerMetadata: Record<string, unknown> | undefined,
  options: CreateMessageOptions,
  source: string,
): unknown[] {
  const openrouter = (providerMetadata?.openrouter as Record<string, unknown> | undefined)?.reasoning_details
  const details: unknown[] = options.reasoning?.preserve && Array.isArray(openrouter) ? [...openrouter] : []
  // One item can stream as several summary parts; its last part carries the content.
  const encrypted = new Map<string, string>()
  for (const part of reasoning ?? []) {
    const meta = part.providerMetadata?.openai as { itemId?: unknown; reasoningEncryptedContent?: unknown } | undefined
    if (typeof meta?.itemId === 'string' && typeof meta.reasoningEncryptedContent === 'string') {
      encrypted.set(meta.itemId, meta.reasoningEncryptedContent)
    }
  }
  for (const data of encrypted.values()) {
    details.push({ type: 'reasoning.encrypted', data, format: STATELESS_REASONING_FORMAT, source } satisfies EncryptedReasoningDetail)
  }
  return details
}

// ---------------------------------------------------------------------------
// Video projection: keep conversion-cache messages immutable. Providers with a
// request-body hook need temporary text placeholders; native providers receive
// SDK file parts. Neither route changes a video's position in the history.
// ---------------------------------------------------------------------------

function prepareVideoMessages(messages: CoreMessage[], model: LanguageModel, media: MediaSupport): { messages: CoreMessage[]; model: LanguageModel } {
  const target = model as Exclude<LanguageModel, string> & {
    transformRequestBody?: (body: Record<string, unknown>) => Record<string, unknown>
  }
  // Anthropic and OpenAI models have a request-body hook too, but no video
  // input: a raw video_url part there is a provider 400, not a video.
  const noVideo = !media.video || /^(anthropic|openai)\./.test(target.provider)
  const bypass = !noVideo && typeof target.transformRequestBody === 'function'
  let videos: Map<string, string> | undefined
  let projected: CoreMessage[] | undefined
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const message = messages[messageIndex]
    if (message.role !== 'user' || !Array.isArray(message.content)) continue
    let content: typeof message.content | undefined
    for (let partIndex = 0; partIndex < message.content.length; partIndex++) {
      const part = message.content[partIndex]
      const video = part as unknown as { type: string; url?: string }
      if (video.type !== '__adf_video' || typeof video.url !== 'string') continue
      // The executor normally filters unsupported history video. Direct calls
      // such as model_invoke still get a clear error before anything is sent.
      if (noVideo) throw new Error(`Video input is not supported by this provider (${target.provider}).`)
      content ??= message.content.slice()
      if (bypass) {
        // The marker exists only during SDK validation and is replaced before
        // HTTP serialization. A unique marker cannot match ordinary user text.
        const marker = `__adf_video_${randomUUID()}__`
        videos ??= new Map()
        videos.set(marker, video.url)
        content[partIndex] = { type: 'text', text: marker, providerOptions: part.providerOptions }
      } else {
        content[partIndex] = {
          type: 'file',
          data: /^https?:\/\//.test(video.url) ? new URL(video.url) : video.url,
          mediaType: video.url.match(/^data:(video\/[^;,]+)/)?.[1] ?? 'video/mp4',
          providerOptions: part.providerOptions,
        }
      }
    }
    if (content) {
      projected ??= messages.slice()
      projected[messageIndex] = { ...message, content }
    }
  }
  if (!projected) return { messages, model }
  if (videos) return { messages: projected, model: wrapModelWithVideo(model, videos) }

  // OpenRouter accepts video URLs directly, but its supportedUrls declaration
  // omits video. Avoid the SDK downloading a remote video before serialization.
  if (target.provider === 'openrouter') {
    return {
      messages: projected,
      model: new Proxy(target, {
        get(current, prop, receiver) {
          if (prop === 'supportedUrls') return { ...current.supportedUrls, 'video/*': [/^https?:\/\//] }
          return Reflect.get(current, prop, receiver)
        },
      }),
    }
  }
  throw new Error(`Video input is not supported by this provider (${target.provider}).`)
}

/** Replace placeholders on a call-local receiver, never patch the shared model. */
function wrapModelWithVideo(model: LanguageModel, videos: ReadonlyMap<string, string>): LanguageModel {
  const target = model as Exclude<LanguageModel, string> & {
    transformRequestBody: (body: Record<string, unknown>) => Record<string, unknown>
  }
  const requestModel = Object.create(target) as typeof target
  requestModel.transformRequestBody = (body: Record<string, unknown>) => {
    const transformed = target.transformRequestBody.call(requestModel, body)
    const messages = transformed.messages as Array<Record<string, unknown>> | undefined
    if (!messages) return transformed
    return {
      ...transformed,
      messages: messages.map(message => {
        if (message.role !== 'user') return message
        const content = typeof message.content === 'string'
          ? [{ type: 'text', text: message.content }]
          : message.content
        if (!Array.isArray(content)) return message
        let changed = false
        const replaced = content.map(part => {
          const url = part.type === 'text' ? videos.get(part.text) : undefined
          if (url === undefined) return part
          changed = true
          const { text: _text, ...rest } = part
          return { ...rest, type: 'video_url', video_url: { url } }
        })
        return changed ? { ...message, content: replaced } : message
      }),
    }
  }
  return requestModel
}

/**
 * State a provider binds to ONE call. The headers identify the call to the
 * provider's fetch wrapper (and are re-sent on every SDK retry), the optional
 * `getResponseMeta` reads back the metadata of THAT call's response, and
 * `release` drops both once the call is finished.
 */
export interface RequestScope {
  headers: Record<string, string>
  /** This call's response metadata (e.g. rate-limit headers), if the provider
   *  records it per request. Read before `release`. */
  getResponseMeta?: () => Record<string, unknown> | undefined
  release: () => void
}

export interface AiSdkProviderOptions {
  /** Stable config provider id, distinct from the user-facing display name. */
  providerId?: string
  /** Factory family (ProviderConfig.type) — what downstream code branches on. */
  providerType?: ProviderType
  /** Merged into providerOptions on every call (e.g. { openai: { store: false } }) */
  defaultProviderOptions?: Record<string, Record<string, unknown>>
  /** Explicit Claude cache breakpoints, placed before transient instructions. */
  promptCaching?: PromptCacheProvider
  /** The media this connector can carry (LLMProvider.media). Absent: all three. */
  media?: MediaSupport
  /** Where CreateMessageOptions.promptCacheKey goes: the `promptCacheKey`
   *  option (OpenAI and ChatGPT Responses: `prompt_cache_key`), or xAI's
   *  `x-grok-conv-id` header, which routes a conversation to one cache. */
  promptCacheKeyOption?: 'openai' | 'xai'
  /** If set, merges CreateMessageOptions.providerParams into providerOptions[key] */
  forwardProviderParams?: string
  /** Called before each request with the system prompt — used by providers
   *  whose fetch wrapper needs to inject it into the request body.
   *  Provider-wide state: only safe when no two calls overlap. Prefer
   *  `beginRequest`, which binds the prompt to the individual request. */
  onBeforeRequest?: (system: string | undefined) => void
  /** Per-request counterpart of onBeforeRequest: returns headers that identify
   *  this call to the provider's fetch wrapper, plus a `release` run once the
   *  call (and any SDK retry of it) has finished. Takes precedence over
   *  onBeforeRequest — a provider instance is shared across the main turn,
   *  side loops, model_invoke and lambda handlers, which can overlap. */
  beginRequest?: (system: string | undefined) => RequestScope
  /** Skip validateConfig preflight (provider only supports streaming). */
  streamOnly?: boolean
  /** Which native reasoning mapping to use when normalizing CreateMessageOptions.reasoning. */
  reasoningStyle?: RequestReasoningStyle
  /** Send stored thinking back as `reasoning_content`. The model's chat template
   *  keeps what it was trained on, and the engine reuses its prompt cache. */
  sendThinking?: boolean
  /** Tokens one request can use (LLMProvider.contextLimit). */
  contextLimit?: () => number | undefined
  /** Called after each request to retrieve provider-specific metadata (e.g. rate
   *  limit headers). Provider-wide state: only consulted when the call has no
   *  RequestScope of its own, since overlapping calls would otherwise read each
   *  other's response. Prefer `beginRequest().getResponseMeta`. */
  getResponseMeta?: () => Record<string, unknown> | undefined
}

/**
 * Single LLM provider adapter that wraps any Vercel AI SDK LanguageModel.
 * Implements the ADF LLMProvider interface so all call sites (agent-executor)
 * remain unchanged.
 */
export class AiSdkProvider implements LLMProvider {
  readonly name: string
  readonly providerId?: string
  readonly providerType?: ProviderType
  readonly modelId: string
  readonly media?: MediaSupport

  private model: LanguageModel
  private requestDelayMs: number
  private options?: AiSdkProviderOptions
  /** Tags the encrypted reasoning this provider returns; only a provider with the same tag sends it back. */
  private readonly reasoningSource: string

  constructor(model: LanguageModel, name: string, modelId: string, requestDelayMs = 0, options?: AiSdkProviderOptions) {
    this.model = model
    this.name = name
    this.providerId = options?.providerId ?? name
    this.providerType = options?.providerType
    this.modelId = modelId
    this.media = options?.media
    this.requestDelayMs = requestDelayMs
    this.options = options
    this.reasoningSource = `${this.providerId}/${modelId}`
  }

  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    const cachedPrompt = withPromptCacheBreakpoints(
      options.system || undefined,
      convertMessages(options.messages, this.reasoningSource, this.options?.sendThinking),
      options.oneShot ? undefined : this.options?.promptCaching,
    )
    let messages = cachedPrompt.messages
    // Append dynamic instructions as a trailing user message so the system
    // prompt stays stable and provider-side prompt caching is preserved.
    if (options.dynamicInstructions) {
      messages = [...messages, { role: 'user', content: options.dynamicInstructions } as CoreMessage]
    }
    const tools = options.tools?.length ? convertTools(options.tools) : undefined

    // Normalize reasoning config to this provider's native shape.
    const reasoningPlan = planReasoning(this.options?.reasoningStyle, options, options.maxTokens, this.modelId)

    // Project video without mutating cached history or the shared model.
    const videoRequest = prepareVideoMessages(messages, this.model, connectorMedia(this))
    messages = videoRequest.messages
    const model = videoRequest.model

    // Build common call settings
    const callSettings: Record<string, unknown> = {
      model,
      system: cachedPrompt.system,
      messages,
      maxRetries: 3
    }
    if (options.maxTokens && options.maxTokens > 0) {
      // AI SDK v5+ renamed this call setting to `maxOutputTokens`; passing the old
      // `maxTokens` key is silently ignored, leaving the response uncapped.
      callSettings.maxOutputTokens = options.maxTokens
    }
    // No cap set: each provider applies the model's own limit. (The Anthropic
    // API requires max_tokens; @ai-sdk/anthropic fills it from its model table.)
    if (tools) callSettings.tools = tools
    if (options.signal) callSettings.abortSignal = options.signal

    // Sent as stored. Models that take no sampling parameters (thinking on,
    // reasoning models) have them dropped by the AI SDK with a warning.
    if (options.temperature !== undefined) callSettings.temperature = options.temperature
    if (options.topP !== undefined) callSettings.topP = options.topP

    // Reasoning provider options (Anthropic thinking / OpenRouter reasoning / OpenAI effort)
    if (reasoningPlan?.providerOptions) {
      callSettings.providerOptions = reasoningPlan.providerOptions
      // If we've already learned this OpenRouter model mandates reasoning, don't
      // re-send the disable (it would 400 every turn) — let it reason and display.
      if (mandatoryReasoningModels.has(this.modelId)) {
        dropOpenrouterReasoningDisable(callSettings)
      }
    }

    // Merge default provider options (e.g. store: false for chatgpt-subscription)
    if (this.options?.defaultProviderOptions) {
      const existing = (callSettings.providerOptions ?? {}) as Record<string, Record<string, unknown>>
      for (const [ns, opts] of Object.entries(this.options.defaultProviderOptions)) {
        existing[ns] = { ...opts, ...(existing[ns] ?? {}) }
      }
      callSettings.providerOptions = existing
    }

    // Forward provider_params to providerOptions namespace
    if (this.options?.forwardProviderParams && options.providerParams) {
      const ns = this.options.forwardProviderParams
      const existing = (callSettings.providerOptions ?? {}) as Record<string, Record<string, unknown>>
      existing[ns] = { ...options.providerParams, ...(existing[ns] ?? {}) }
      callSettings.providerOptions = existing
    }

    // Route the requests of one conversation to one prompt cache. Options set
    // above (provider_params) win over the default key.
    const cacheKey = options.oneShot ? undefined : options.promptCacheKey
    const cacheKeyOption = this.options?.promptCacheKeyOption
    if (cacheKey && cacheKeyOption === 'openai') {
      const existing = (callSettings.providerOptions ?? {}) as Record<string, Record<string, unknown>>
      existing.openai = { promptCacheKey: cacheKey, ...(existing.openai ?? {}) }
      callSettings.providerOptions = existing
    } else if (cacheKey && cacheKeyOption === 'xai') {
      callSettings.headers = { ...(callSettings.headers as Record<string, string> | undefined), 'x-grok-conv-id': cacheKey }
    }

    // Tell the fetch wrapper (e.g. chatgpt-subscription) this request's system
    // prompt, since the AI SDK's Responses model drops `system`. The per-request
    // form rides on call headers the SDK re-sends on every retry, so overlapping
    // calls on one shared provider instance can't swap each other's prompts.
    const requestScope = this.options?.beginRequest?.(options.system)
    if (requestScope) {
      callSettings.headers = { ...(callSettings.headers as Record<string, string> | undefined), ...requestScope.headers }
    } else if (this.options?.onBeforeRequest) {
      this.options.onBeforeRequest(options.system)
    }

    if (reasoningPlan?.headers) {
      callSettings.headers = { ...(callSettings.headers as Record<string, string> | undefined), ...reasoningPlan.headers }
    }

    // Stream-only providers (e.g. chatgpt-subscription) force `stream: true` in
    // the request body, so the backend always returns SSE.  We must use streamText
    // even when the caller didn't provide an onTextDelta callback (e.g. compaction).
    const mustStream = !!options.onTextDelta || !!this.options?.streamOnly

    logger.info(`[AiSdkProvider] createMessage: model=${this.modelId}, streaming=${mustStream}, maxOutputTokens=${callSettings.maxOutputTokens ?? 'unset'}, temp=${callSettings.temperature ?? 'unset'}, tools=${options.tools?.length ?? 0}`, { category: 'Provider' })

    // Normalize all provider failures (streaming or not) into enriched errors
    // so the executor and UI always see status code + response-body detail.
    const run = mustStream
      ? this.streamingRequest(callSettings, options, requestScope)
      : this.nonStreamingRequest(callSettings, options, requestScope)
    return run
      .catch((err) => { throw noteReasoningLevel(toProviderError(err), reasoningPlan?.level) })
      // Release the request-scoped instructions only once the call is fully
      // done — the SDK's internal retries must still resolve them.
      .finally(() => requestScope?.release())
  }

  contextLimit(): number | undefined {
    return this.options?.contextLimit?.()
  }

  async validateConfig(): Promise<{ valid: boolean; error?: string }> {
    // Providers that only support streaming (e.g. chatgpt-subscription) can't
    // be validated with a generateText call — skip the preflight check.
    if (this.options?.streamOnly) {
      return { valid: true }
    }
    logger.info(`[AiSdkProvider] validateConfig preflight START: provider=${this.name} model=${this.modelId} style=${this.options?.reasoningStyle ?? 'none'}`, { category: 'Provider' })
    const t0 = Date.now()
    try {
      await aiSdk().generateText({
        model: this.model,
        prompt: 'hi',
        // OpenAI enforces max_output_tokens >= 16 on newer models; anything
        // lower fails the preflight with a 400 before auth is even checked.
        maxOutputTokens: 16,
        // Bound the preflight so a stalled provider can't hang agent startup
        // indefinitely (it runs before the agent enters the 'thinking' state).
        abortSignal: AbortSignal.timeout(30000)
      })
      logger.info(`[AiSdkProvider] validateConfig preflight OK (${Date.now() - t0}ms): ${this.modelId}`, { category: 'Provider' })
      return { valid: true }
    } catch (error) {
      logger.error(`[AiSdkProvider] validateConfig preflight FAILED (${Date.now() - t0}ms): ${this.modelId}: ${extractErrorMessage(error)}`, { category: 'Provider' })
      return { valid: false, error: extractErrorMessage(error) }
    }
  }

  // --- Streaming ---

  /**
   * Retry once if OpenRouter rejects a reasoning *disable* as mandatory: strip the
   * disable, record the model, and re-run so the (unavoidable) reasoning is produced
   * and displayed rather than failing the turn. See [[project_openrouter_first_class]].
   */
  private async withMandatoryReasoningRetry(
    callSettings: Record<string, unknown>,
    run: () => Promise<LLMResponse>
  ): Promise<LLMResponse> {
    try {
      return await run()
    } catch (err) {
      if (
        this.options?.reasoningStyle === 'openrouter' &&
        isReasoningMandatoryError(err) &&
        dropOpenrouterReasoningDisable(callSettings)
      ) {
        rememberMandatoryReasoningModel(this.modelId)
        logger.warn(`[AiSdkProvider] ${this.modelId} mandates reasoning — retrying without disable; reasoning will be shown`, { category: 'Provider' })
        return await run()
      }
      throw err
    }
  }

  private streamingRequest(callSettings: Record<string, unknown>, options: CreateMessageOptions, scope?: RequestScope): Promise<LLMResponse> {
    return this.withMandatoryReasoningRetry(callSettings, () => this.streamOnce(callSettings, options, scope))
  }

  private nonStreamingRequest(callSettings: Record<string, unknown>, options: CreateMessageOptions, scope?: RequestScope): Promise<LLMResponse> {
    return this.withMandatoryReasoningRetry(callSettings, () => this.generateOnce(callSettings, options, scope))
  }

  /**
   * Provider-specific response metadata for THIS call. A request scope keys it
   * by the individual request, so overlapping calls on one shared provider
   * instance can't read each other's rate-limit headers; the provider-wide
   * accessor is the fallback for providers/paths that have no scope.
   */
  private readResponseMeta(scope?: RequestScope): Record<string, unknown> | undefined {
    if (scope?.getResponseMeta) return scope.getResponseMeta()
    return this.options?.getResponseMeta?.()
  }

  private async streamOnce(
    callSettings: Record<string, unknown>,
    options: CreateMessageOptions,
    scope?: RequestScope
  ): Promise<LLMResponse> {
    if (this.requestDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.requestDelayMs))
    }
    logger.info(`[AiSdkProvider] Starting streamText for ${this.modelId}`, { category: 'Provider' })
    const { streamText } = aiSdk()
    const result = streamText(callSettings as Parameters<typeof streamText>[0])

    // Forward deltas as they arrive
    let partCount = 0
    const partTypes: Record<string, number> = {}
    // Reasoning arrives as one or more parts (e.g. one per codex summary
    // section); separate them with a blank line and strip "<!-- -->" body
    // placeholders (see sanitizeReasoningText).
    const reasoningSanitizer = createReasoningDeltaSanitizer()
    let lastReasoningId: string | undefined
    let reasoningEmitted = false
    let writingCallId: string | undefined
    for await (const part of result.fullStream) {
      partCount++
      partTypes[part.type] = (partTypes[part.type] ?? 0) + 1
      if (part.type === 'text-delta') {
        options.onTextDelta?.(part.text)
      } else if (part.type === 'reasoning-delta' && options.onThinkingDelta) {
        const partId = (part as any).id as string | undefined
        let prefix = ''
        if (partId !== lastReasoningId) {
          prefix = reasoningSanitizer.flush()
          if (reasoningEmitted) prefix += '\n\n'
          lastReasoningId = partId
        }
        const text = prefix + reasoningSanitizer.push((part as any).text ?? (part as any).delta ?? '')
        if (text) {
          options.onThinkingDelta(text)
          reasoningEmitted = true
        }
      } else if (part.type === 'tool-input-start') {
        writingCallId = part.id
        options.onToolCallStart?.(part.toolName)
      } else if (part.type === 'tool-input-delta') {
        if (part.id === writingCallId) options.onToolCallDelta?.(part.delta)
      } else if (part.type === 'error') {
        logger.error(`[AiSdkProvider] Stream error: ${extractErrorMessage(part.error)}`, { category: 'Provider' })
        // Surface streaming errors with the full readable message and the
        // status/code metadata preserved for executor classification.
        throw toProviderError(part.error)
      }
    }
    const reasoningTail = reasoningSanitizer.flush()
    if (reasoningTail && options.onThinkingDelta) options.onThinkingDelta(reasoningTail)
    logger.info(`[AiSdkProvider] Stream complete: ${partCount} parts ${JSON.stringify(partTypes)}`, { category: 'Provider' })

    // Collect final values (already resolved after fullStream is consumed)
    const [text, reasoning, toolCalls, finishReason, usage, providerMetadata] = await Promise.all([
      result.text,
      result.reasoning,
      result.toolCalls,
      result.finishReason,
      result.usage,
      result.providerMetadata,
    ])

    return this.toResponse({ text, reasoning, toolCalls, finishReason, usage, providerMetadata }, options, scope)
  }

  // --- Non-streaming ---

  private async generateOnce(
    callSettings: Record<string, unknown>,
    options: CreateMessageOptions,
    scope?: RequestScope
  ): Promise<LLMResponse> {
    if (this.requestDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.requestDelayMs))
    }
    const result = await aiSdk().generateText(callSettings as Parameters<typeof generateText>[0])
    return this.toResponse(result, options, scope)
  }

  private toResponse(result: SdkResult, options: CreateMessageOptions, scope?: RequestScope): LLMResponse {
    const providerMetadata = result.providerMetadata as Record<string, unknown> | undefined
    const reasoningDetails = responseReasoningDetails(result.reasoning, providerMetadata, options, this.reasoningSource)
    const resp = buildResponse(
      result.text, result.reasoning, result.toolCalls, result.finishReason, result.usage,
      options, this.name, reasoningDetails, providerMetadata
    )
    resp.providerMetadata = mergeProviderMetadata(resp.providerMetadata, providerMetadata, this.readResponseMeta(scope))
    return resp
  }
}

/** The fields of a streamText / generateText result a response is built from. */
interface SdkResult {
  text: string
  reasoning: ReasoningPart[]
  toolCalls: ToolCall[]
  finishReason: string
  usage: FlexibleUsage | undefined
  providerMetadata: unknown
}

// ---------------------------------------------------------------------------
// Message conversion: LLMMessage[] → AI SDK ModelMessage[]
// ---------------------------------------------------------------------------

type CoreMessage = Parameters<typeof generateText>[0] extends { messages?: infer M } ? NonNullable<M> extends Array<infer T> ? T : never : never

function formatUtcTimestamp(ms: number): string {
  const d = new Date(ms)
  const y = d.getUTCFullYear()
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0')
  const da = String(d.getUTCDate()).padStart(2, '0')
  const h = String(d.getUTCHours()).padStart(2, '0')
  const mi = String(d.getUTCMinutes()).padStart(2, '0')
  const s = String(d.getUTCSeconds()).padStart(2, '0')
  return `[${y}-${mo}-${da} ${h}:${mi}:${s} UTC]`
}

// Cache for converted messages — keyed by the messages array reference.
// Auto-invalidates when the session's array is replaced (e.g. restoreMessages, pruneHistory)
// or a provider with another reasoning source converts it.
const convertedCacheMap = new WeakMap<LLMMessage[], {
  length: number
  reasoningSource: string | undefined
  sendThinking: boolean
  result: CoreMessage[]
  toolNameMap: Map<string, string>
}>()

/**
 * The AI SDK's OpenAI-compatible provider only allows audio/wav and audio/mpeg
 * through its file part validator. Coerce unsupported audio MIME types to wav
 * so the SDK doesn't reject them at schema validation time. The actual API
 * provider handles codec negotiation.
 */
const SDK_AUDIO_MIME: Record<string, string> = {
  wav: 'audio/wav', mp3: 'audio/mpeg',
}
function toSdkAudioMime(format: string): string {
  return SDK_AUDIO_MIME[format] ?? 'audio/wav'
}

/**
 * Extract multimodal content blocks as AI SDK parts.
 * Video blocks stay as markers in the shared conversion cache and are projected
 * into native file parts or request-body placeholders by prepareVideoMessages.
 */
function extractMediaParts(content: ContentBlock[]): unknown[] {
  const parts: unknown[] = []
  for (const b of content) {
    if (b.type === 'image_url' && b.image_url) {
      const match = b.image_url.url.match(/^data:([^;]+);base64,(.+)$/)
      if (match) parts.push({ type: 'image', image: match[2], mediaType: match[1] })
    } else if (b.type === 'input_audio' && b.input_audio) {
      parts.push({ type: 'file', data: b.input_audio.data, mediaType: toSdkAudioMime(b.input_audio.format) })
    } else if (b.type === 'video_url' && b.video_url) {
      // Marker: projected per request by prepareVideoMessages before SDK validation
      parts.push({ type: '__adf_video', url: b.video_url.url })
    }
  }
  return parts
}

/** `[timestamp] [S<seq>]` prefix for a message's text (see convertSingleMessage). */
export function messageTextPrefix(msg: LLMMessage): string {
  const ts = msg.created_at ? formatUtcTimestamp(msg.created_at) : ''
  const marker = (msg.seq != null && msg.role !== 'assistant') ? `[S${msg.seq}]` : ''
  return ts && marker ? `${ts} ${marker}` : ts || marker
}

function convertSingleMessage(msg: LLMMessage, toolNameMap: Map<string, string>, reasoningSource: string | undefined, sendThinking: boolean): CoreMessage | CoreMessage[] | null {
  // Provenance marker: injected ONLY at conversion time (never stored in
  // content_json) so the agent can cite loop rows / adf_audit blobs by seq.
  // Seqs are immutable → prompt-cache prefixes stay stable.
  //
  // Deliberately NOT put on the agent's OWN assistant messages: seeing every
  // prior assistant turn prefixed with [S<seq>] made the model imitate the
  // prefix in fresh replies (it leaked into user-facing chat). The marker is
  // provenance for messages the agent RECEIVES (user/tool) — the sources it
  // cites. To cite one of its own past statements the agent looks the seq up
  // in adf_loop/adf_audit. Timestamps still ride along on assistant messages.
  const marker = (msg.seq != null && msg.role !== 'assistant') ? `[S${msg.seq}]` : ''
  const prefix = messageTextPrefix(msg)

  if (typeof msg.content === 'string') {
    const text = prefix ? `${prefix} ${msg.content}` : msg.content
    return { role: msg.role, content: text } as CoreMessage
  }

  if (!Array.isArray(msg.content)) return null

  if (msg.role === 'assistant') {
    const parts: unknown[] = []
    const reasoningDetails: unknown[] = []
    let hasContent = false
    // Marker goes on the first text part only — the agent can cite its own
    // statements. Never inside tool_use/tool_result parts (schema-typed).
    let assistantMarkerPending = marker !== ''
    for (const block of msg.content) {
      if (block.type === 'text' && block.text) {
        const text = assistantMarkerPending ? `${marker} ${block.text}` : block.text
        assistantMarkerPending = false
        parts.push({ type: 'text', text })
        hasContent = true
      } else if (block.type === 'tool_use') {
        if (block.id && block.name) toolNameMap.set(block.id, block.name)
        parts.push({
          type: 'tool-call',
          toolCallId: block.id,
          toolName: block.name,
          input: block.input ?? {}
        })
        hasContent = true
      } else if (sendThinking && block.type === 'thinking') {
        if (block.thinking && !block.interrupted) parts.push({ type: 'reasoning', text: block.thinking })
      } else if (block.type === 'thinking' && Array.isArray(block.reasoning_details)) {
        // Round-trip reasoning across tool-call turns. Encrypted Responses items
        // go back, in place, only to the provider and model that made them,
        // without an item id (the backend stores nothing to refer to). The
        // OpenRouter provider reads assistant message-level
        // providerOptions.openrouter.reasoning_details, then signature-filters
        // and dedups itself. Thinking blocks without details are not sent.
        for (const detail of block.reasoning_details) {
          if (!isEncryptedReasoningDetail(detail)) reasoningDetails.push(detail)
          else if (detail.source === reasoningSource) {
            parts.push({ type: 'reasoning', text: '', providerOptions: { openai: { reasoningEncryptedContent: detail.data } } })
          }
        }
      }
    }
    if (hasContent) {
      const assistantMsg: Record<string, unknown> = { role: 'assistant', content: parts }
      if (reasoningDetails.length > 0) {
        assistantMsg.providerOptions = { openrouter: { reasoning_details: reasoningDetails } }
      }
      return assistantMsg as CoreMessage
    }
  } else if (msg.role === 'user') {
    const toolResults = msg.content.filter((b) => b.type === 'tool_result')
    if (toolResults.length > 0) {
      const parts: unknown[] = []
      for (const block of msg.content) {
        if (block.type === 'tool_result') {
          const outputType = block.is_error ? 'error-text' : 'text'
          parts.push({
            type: 'tool-result',
            toolCallId: block.tool_use_id,
            toolName: toolNameMap.get(block.tool_use_id!) ?? '',
            output: { type: outputType, value: block.content ?? '' }
          })
        }
      }
      const toolMessage = { role: 'tool', content: parts } as CoreMessage

      // Text blocks riding alongside tool_results (mid-batch user interrupts,
      // system notices) must survive as a separate user message — the 'tool'
      // role only carries tool-result parts, so they'd otherwise be dropped
      // from the request entirely.
      const followupParts: unknown[] = msg.content
        .filter((b) => b.type === 'text' && b.text)
        .map((b) => ({ type: 'text', text: b.text }))

      // Multimodal: split media blocks into the same separate user message
      followupParts.push(...extractMediaParts(msg.content))

      if (followupParts.length > 0) {
        const userFollowupMessage = { role: 'user', content: followupParts } as CoreMessage
        return [toolMessage, userFollowupMessage]
      }

      return toolMessage
    } else {
      // Check for multimodal blocks (image/audio)
      const mediaParts = extractMediaParts(msg.content)
      if (mediaParts.length > 0) {
        const parts: unknown[] = []
        const textParts = msg.content
          .filter((b) => b.type === 'text' && b.text)
          .map((b) => b.text)
        const text = textParts.join('\n') || ''
        if (text) {
          parts.push({ type: 'text', text: prefix ? `${prefix} ${text}` : text })
        }
        parts.push(...mediaParts)
        return { role: 'user', content: parts } as CoreMessage
      }

      const textParts = msg.content
        .filter((b) => b.type === 'text' && b.text)
        .map((b) => b.text)
      const text = textParts.join('\n') || ''
      return { role: 'user', content: prefix ? `${prefix} ${text}` : text } as CoreMessage
    }
  }

  return null
}

// Exported for tests (marker injection / cache behavior); production entry is
// AiSdkProvider.createMessage.
export function convertMessages(messages: LLMMessage[], reasoningSource?: string, sendThinking = false): CoreMessage[] {
  // Reuse the cache when only new messages were appended.
  const cached = convertedCacheMap.get(messages)
  const reuse = cached && cached.length <= messages.length && cached.reasoningSource === reasoningSource && cached.sendThinking === sendThinking
  const result = reuse ? [...cached.result] : []
  const toolNameMap = reuse ? new Map(cached.toolNameMap) : new Map<string, string>()
  for (let i = reuse ? cached.length : 0; i < messages.length; i++) {
    const converted = convertSingleMessage(messages[i], toolNameMap, reasoningSource, sendThinking)
    if (Array.isArray(converted)) result.push(...converted)
    else if (converted) result.push(converted)
  }
  convertedCacheMap.set(messages, { length: messages.length, reasoningSource, sendThinking, result, toolNameMap })
  return result
}

// ---------------------------------------------------------------------------
// Tool conversion: ToolProviderFormat[] → AI SDK ToolSet
// ---------------------------------------------------------------------------

function convertTools(tools: ToolProviderFormat[]): ToolSet {
  const { jsonSchema } = aiSdk()
  const toolSet: ToolSet = {}
  for (const tool of tools) {
    // Use inputSchema (not parameters) — the AI SDK's prepareToolsAndToolChoice
    // reads tool.inputSchema directly when building the provider request.
    toolSet[tool.name] = {
      description: tool.description,
      inputSchema: jsonSchema(tool.input_schema as any)
    } as any
  }
  return toolSet
}

// ---------------------------------------------------------------------------
// Response conversion: AI SDK result → LLMResponse
// ---------------------------------------------------------------------------

interface ToolCall {
  toolCallId: string
  toolName: string
  input: unknown
}

interface ReasoningPart {
  text: string
  providerMetadata?: Record<string, unknown>
}

function buildResponse(
  text: string,
  reasoning: ReasoningPart[] | undefined,
  toolCalls: ToolCall[],
  finishReason: string,
  usage: FlexibleUsage | undefined,
  options: CreateMessageOptions,
  providerName: string,
  reasoningDetails: unknown[],
  rawProviderMetadata?: Record<string, unknown>
): LLMResponse {
  const content: ContentBlock[] = []

  // Thinking block: the visible reasoning text plus the reasoning_details the
  // next tool-call turn sends back. Encrypted-only turns have empty text but
  // still need the block to carry the details.
  // Parts are distinct reasoning segments (e.g. codex summary sections) — join
  // with a blank line so headlines don't run together, and strip placeholders.
  const thinkingText = reasoning?.length
    ? reasoning.map((r) => sanitizeReasoningText(r.text)).filter(Boolean).join('\n\n')
    : ''
  if (thinkingText || reasoningDetails.length > 0) {
    content.push({
      type: 'thinking',
      thinking: thinkingText,
      ...(reasoningDetails.length > 0 ? { reasoning_details: reasoningDetails } : {}),
    })
  }

  // Text
  if (text) {
    content.push({ type: 'text', text })
  }

  // Tool calls
  for (const tc of toolCalls) {
    // tc.input is already parsed by AI SDK, but stays a string if parsing failed.
    const parsedInput = typeof tc.input === 'string'
      ? parseToolInput(tc.input)
      : tc.input ?? {}

    content.push({
      type: 'tool_use',
      // Some backends (e.g. the codex Responses backend) occasionally emit a
      // function_call with an empty call id; persisting it poisons the history —
      // the API rejects every subsequent request with "Invalid input[n].call_id".
      id: tc.toolCallId || `toolu_gen_${crypto.randomUUID()}`,
      name: tc.toolName,
      input: parsedInput
    })
  }

  // Map finish reason
  const stopReason = mapFinishReason(finishReason)

  // Token usage — fall back to client-side estimation per side. A side is
  // estimated when the provider omitted it, or when both sides came back 0/absent
  // (the "no usage at all" case). A side the provider did report as a number is
  // never overwritten, so a partial report keeps its exact half.
  const usageData = usage ?? {}
  const reportedInput = usageData.promptTokens ?? usageData.inputTokens
  const reportedOutput = usageData.completionTokens ?? usageData.outputTokens
  let inputTokens = reportedInput ?? 0
  let outputTokens = reportedOutput ?? 0
  const noUsageAtAll = inputTokens === 0 && outputTokens === 0
  const estimateInput = noUsageAtAll || reportedInput === undefined
  const estimateOutput = noUsageAtAll || reportedOutput === undefined
  // Any estimated side taints the pair for cost purposes — estimated tokens ×
  // real prices would produce fake dollars, so downstream withholds cost_usd.
  const usageEstimated = estimateInput || estimateOutput

  if (usageEstimated) {
    // Hot path: use the cheap char-based estimate, never the real BPE tokenizer.
    // This runs on the main-process thread for every LLM call of every agent, and
    // the real tokenizer walks the entire message history each time. Consumers of
    // these numbers (usage analytics, burn rate, the auto-compact gate, cost
    // display) are all approximation-tolerant — and this branch only fires for a
    // side the provider did not report, so there is no exact figure to lose.
    const tokenCounter = getTokenCounterService()

    if (estimateInput) {
      inputTokens = tokenCounter.estimateMessagesTokens(
        options.system
          ? [{ role: 'system', content: options.system }, ...options.messages]
          : options.messages
      )
    }
    if (estimateOutput) {
      outputTokens = tokenCounter.estimateMessagesTokens([{ role: 'assistant', content }])
    }
  }

  const cacheReadTokens = usageData.inputTokenDetails?.cacheReadTokens ?? usageData.cachedInputTokens
  const cacheWriteTokens = usageData.inputTokenDetails?.cacheWriteTokens
  const reasoningTokens = usageData.outputTokenDetails?.reasoningTokens ?? usageData.reasoningTokens
  // Exact billed cost from OpenRouter usage accounting (see provider-factory:
  // openrouter models are created with `usage: {include: true}`). Surfaced in
  // the adf namespace so metadata builders don't need provider-specific paths.
  const providerCostUsd = extractOpenRouterCostUsd(rawProviderMetadata)

  return {
    id: `${providerName}-${Date.now()}`,
    content,
    stop_reason: stopReason,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens
    },
    providerMetadata: {
      adf: {
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
        ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
        ...(providerCostUsd !== undefined ? { costUsd: providerCostUsd, costSource: 'provider' } : {}),
        ...(usageEstimated ? { usageEstimated: true } : {}),
      }
    },
  }
}

/** Read OpenRouter usage accounting's exact billed cost (USD) when present. */
function extractOpenRouterCostUsd(providerMetadata?: Record<string, unknown>): number | undefined {
  const or = providerMetadata?.openrouter as Record<string, unknown> | undefined
  const orUsage = or?.usage as Record<string, unknown> | undefined
  const cost = orUsage?.cost
  return typeof cost === 'number' && Number.isFinite(cost) ? cost : undefined
}

interface FlexibleUsage {
  promptTokens?: number
  completionTokens?: number
  inputTokens?: number
  outputTokens?: number
  cachedInputTokens?: number
  reasoningTokens?: number
  inputTokenDetails?: {
    cacheReadTokens?: number
    cacheWriteTokens?: number
  }
  outputTokenDetails?: {
    reasoningTokens?: number
  }
}

function mergeProviderMetadata(
  ...items: Array<Record<string, unknown> | undefined>
): Record<string, unknown> | undefined {
  const merged: Record<string, unknown> = {}
  for (const item of items) {
    if (!item) continue
    for (const [key, value] of Object.entries(item)) {
      if (
        value && typeof value === 'object' && !Array.isArray(value) &&
        merged[key] && typeof merged[key] === 'object' && !Array.isArray(merged[key])
      ) {
        merged[key] = { ...(merged[key] as Record<string, unknown>), ...(value as Record<string, unknown>) }
      } else {
        merged[key] = value
      }
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined
}

function mapFinishReason(reason: string): LLMResponse['stop_reason'] {
  switch (reason) {
    case 'tool-calls':
      return 'tool_use'
    case 'length':
      return 'max_tokens'
    case 'stop':
    default:
      return 'end_turn'
  }
}
