import type { LLMMessage, LLMResponse, ReasoningConfig } from '../../shared/types/provider.types'
import type { ToolProviderFormat } from '../../shared/types/tool.types'
import type { ProviderType } from '../../shared/constants/adf-defaults'
import type { MediaSupport } from '../../shared/types/media.types'

export interface CreateMessageOptions {
  system: string
  messages: LLMMessage[]
  tools?: ToolProviderFormat[]
  maxTokens?: number
  temperature?: number
  topP?: number
  signal?: AbortSignal
  onTextDelta?: (delta: string) => void
  onThinkingDelta?: (delta: string) => void
  /** The model began to write a call of this tool. */
  onToolCallStart?: (name: string) => void
  /** The next piece of that call's input JSON. The whole input is in the response. */
  onToolCallDelta?: (json: string) => void
  /** @deprecated Use `reasoning.max_tokens`. Still honored as a legacy Anthropic budget. */
  thinkingBudget?: number
  /** Provider-agnostic reasoning config; normalized per provider via reasoningStyle. */
  reasoning?: ReasoningConfig
  /** Per-turn dynamic instructions injected as a trailing user message.
   *  Kept separate from `system` so the system prompt remains stable for prompt caching. */
  dynamicInstructions?: string
  /** Provider-specific options forwarded as providerOptions to the AI SDK. */
  providerParams?: Record<string, unknown>
  /** Stable id of the conversation this request continues (agent + loop).
   *  OpenAI and ChatGPT send it as `prompt_cache_key`, Grok as the
   *  `x-grok-conv-id` header, so requests that share a prefix reach the same cache.
   *  The Claude subscription ends the loop's older sessions by it. */
  promptCacheKey?: string
  /** A request whose prefix is not sent again (compaction summary,
   *  model_invoke). It gets no cache breakpoints or cache key: a cache write
   *  costs more than plain input and would never be read. */
  oneShot?: boolean
}

/**
 * Abstract interface that all LLM providers must implement.
 */
export interface LLMProvider {
  readonly name: string
  /** Settings key of the provider entry (opaque, e.g. `custom:abc123`). */
  readonly providerId?: string
  /** Which factory family built this provider — the only reliable way to
   *  branch on provider semantics, since providerId is an opaque key. */
  readonly providerType?: ProviderType
  readonly modelId: string
  /** The media this connector can carry to its provider, declared by the
   *  connector itself (media-capabilities.ts connectorMedia reads it).
   *  Absent: image, audio and video. */
  readonly media?: MediaSupport

  /** Tokens one request to the model can use, prompt and reply together.
   *  Absent or undefined: not known. Read before every request, as the owner
   *  can change it while the agent runs. */
  contextLimit?(): number | undefined

  createMessage(options: CreateMessageOptions): Promise<LLMResponse>
  validateConfig(): Promise<{ valid: boolean; error?: string }>
  /** The conversation with this key is over: end what the connector keeps for it between requests. */
  endConversation?(promptCacheKey: string): void
}
