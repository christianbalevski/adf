/**
 * A reasoning level in the model's own words ("low", "max", "persistent", …).
 * Sent to the provider as stored; there is no cross-vendor scale.
 */
export type ReasoningEffort = string

/**
 * The reasoning levels one model accepts, as its provider lists them. Runtime
 * metadata for pickers and error messages, never stored in the agent file.
 */
export interface ReasoningLevels {
  /** Level names exactly as the provider takes them, lowest to highest. */
  levels: string[]
  /** The level the model uses when none is sent, when the provider says. */
  default?: string
  /** True when the model also takes a reasoning token budget (`reasoning.max_tokens`). */
  budget?: boolean
}

/** A provider's model list, with reasoning levels for the models whose levels are known. */
export interface ProviderModelCatalog {
  models: string[]
  /** Keyed by model id. A model missing here has unknown levels: any level may be typed. */
  reasoning?: Record<string, ReasoningLevels>
  error?: string
}

/**
 * Provider-agnostic reasoning ("thinking") configuration. Normalized by the
 * provider layer into each provider's native shape (Anthropic budgetTokens,
 * OpenRouter `reasoning`, OpenAI reasoningEffort).
 */
export interface ReasoningConfig {
  /** Enable reasoning. Inferred true when effort/max_tokens is set. */
  enabled?: boolean
  /** The model's own reasoning level name, sent to the provider as stored. */
  effort?: ReasoningEffort
  /** Explicit reasoning token budget (Anthropic/Gemini-style). Takes precedence over effort. */
  max_tokens?: number
  /** Use reasoning internally but exclude the trace from the response. */
  exclude?: boolean
  /** Round-trip reasoning_details (incl. encrypted/signature blocks) across tool-call turns. */
  preserve?: boolean
  /**
   * OpenAI Responses reasoning-summary verbosity. The Responses API (incl. the
   * ChatGPT-subscription provider) only returns a *visible* reasoning trace when
   * a summary is requested — defaults to 'auto' for openai-style providers.
   */
  summary?: 'auto' | 'concise' | 'detailed'
}

/** Which native reasoning mapping a provider uses. Set by the provider factory. */
export type ReasoningStyle = 'anthropic' | 'openrouter' | 'openai' | 'xai' | 'none'

/**
 * A file in the agent's Files that a message refers to (a `file_ref` block).
 * The bytes stay in `adf_files`; the runtime loads them when it builds each
 * request. See src/shared/utils/file-ref.ts and ADF spec §13.1.
 */
export interface FileRef {
  /** `adf_files.path`. Rewritten when the file is renamed or moved. */
  path: string
  mime_type: string
  /** Size in bytes when the reference was made. */
  size: number
  /** The file was deleted. The reference stays, as a tombstone. */
  deleted?: true
}

export interface ContentBlock {
  type: 'text' | 'tool_use' | 'tool_result' | 'thinking' | 'image_url' | 'input_audio' | 'video_url' | 'file_ref'
  text?: string
  thinking?: string
  id?: string
  name?: string
  input?: unknown
  tool_use_id?: string
  content?: string
  is_error?: boolean
  /**
   * Structured reasoning detail objects (OpenRouter `reasoning_details` shape:
   * reasoning.text/summary/encrypted with format/signature/data). Persisted on
   * the thinking block so it can be round-tripped to the provider on the next
   * tool-call turn. See [[project_openrouter_first_class]].
   */
  reasoning_details?: unknown[]
  /**
   * Text or thinking the model streamed before the owner interrupted the
   * call (or it stopped): its own output, cut short. Shown with an
   * "Interrupted" label; providers send the text like any other.
   */
  interrupted?: boolean
  // Multimodal: image data as data URI (OpenAI-compatible format)
  image_url?: { url: string }
  // Multimodal: audio data with format hint (OpenAI-compatible format)
  input_audio?: { data: string; format: string }
  // Multimodal: video data as data URI (OpenAI-compatible format)
  video_url?: { url: string }
  // A file in the agent's Files; resolved to media when a request is built
  file_ref?: FileRef
}

export interface LLMMessage {
  role: 'user' | 'assistant'
  content: string | ContentBlock[]
  created_at?: number
  /**
   * adf_loop seq of the row persisting this message, when known. Lifetime-
   * stable identity used for [S<seq>] provenance markers injected at
   * provider-conversion time (never stored in content_json).
   */
  seq?: number
}

export interface LLMResponse {
  id: string
  content: ContentBlock[]
  stop_reason: 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence'
  usage: {
    input_tokens: number
    output_tokens: number
  }
  /** Provider-specific metadata (e.g. rate limit headers from ChatGPT subscription). */
  providerMetadata?: Record<string, unknown>
}
