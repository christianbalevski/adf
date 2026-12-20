import { createHash } from 'node:crypto'
import { PROVIDER_TYPES, type ProviderType } from '../../shared/constants/adf-defaults'
import { mediaKindOfMime } from '../../shared/utils/file-ref'
import type { LLMMessage } from '../../shared/types/provider.types'
import { lazyRequire } from '../utils/lazy-require'

export type TokenizerFamily = 'anthropic' | 'gpt'

const PROVIDER_TYPE_SET: ReadonlySet<string> = new Set(PROVIDER_TYPES.map((p) => p.type))

// Both tokenizers load a multi-MB BPE table (and WASM) at import time — ~100ms
// on the main thread before the first window paints, for a service most
// sessions only reach after the first model call. Loaded on first use instead,
// synchronously: countTokens is sync and called from hot paths.
const gptTokenizer = lazyRequire<typeof import('gpt-tokenizer')>('gpt-tokenizer')
const anthropicPackage = lazyRequire<typeof import('@anthropic-ai/tokenizer')>('@anthropic-ai/tokenizer')

let anthropicTokenizer: ReturnType<typeof import('@anthropic-ai/tokenizer').getTokenizer> | null = null

/**
 * The package's countTokens, on one long-lived tokenizer: countTokens itself
 * builds a tokenizer from the BPE table and frees it on every call (~25 ms).
 */
function anthropicCountTokens(text: string): number {
  anthropicTokenizer ??= anthropicPackage().getTokenizer()
  return anthropicTokenizer.encode(text.normalize('NFKC'), 'all').length
}

// BPE is quadratic in the length of one pre-tokenized chunk: 100k characters
// without whitespace take ~5 s, 400k ~60 s, all on the calling thread (a
// daemon froze compacting a 4 MB tool call). Runs this long are base64,
// minified code or padding, never prose; they are estimated at ~3 characters
// per token, a little above what such runs actually cost, and the rest of the
// text is tokenized as usual.
// Only try the length check at the beginning of each run. Retrying from
// every character of a sub-512 run is costly on JSON tool schemas.
const LONG_RUN = /(?<!\S)\S{512,}/g

function countWithLongRunsEstimated(text: string, count: (text: string) => number): number {
  if (text.length < 512) return count(text)
  let total = 0
  let last = 0
  for (const match of text.matchAll(LONG_RUN)) {
    if (match.index > last) total += count(text.slice(last, match.index))
    total += Math.ceil(match[0].length / 3)
    last = match.index + match[0].length
  }
  if (last === 0) return count(text)
  if (last < text.length) total += count(text.slice(last))
  return total
}

/**
 * Token counting service that supports multiple providers
 */
export class TokenCounterService {
  private readonly requestMessageChars = new WeakMap<LLMMessage[], { length: number; totalChars: number; mediaChars: number }>()
  /** Settings key (or display name) → factory family, registered by provider-factory. */
  private providerTypesByKey = new Map<string, ProviderType>()

  /**
   * Teach the counter which family a provider settings key belongs to.
   * Settings keys are opaque (`custom:abc123`), so callers that only hold the
   * key can still get the right tokenizer once the provider has been built.
   */
  registerProviderType(key: string | undefined, type: ProviderType): void {
    if (key) this.providerTypesByKey.set(key, type)
  }

  /**
   * Pick the tokenizer for a provider. `provider` may be a ProviderType
   * literal, a registered settings key / display name, or anything else (then
   * the model name decides, defaulting to the GPT tokenizer).
   */
  resolveTokenizer(provider: string, model?: string): TokenizerFamily {
    const type: ProviderType | undefined =
      this.providerTypesByKey.get(provider) ??
      (PROVIDER_TYPE_SET.has(provider) ? (provider as ProviderType) : undefined)
    const modelLooksClaude = !!model && model.toLowerCase().includes('claude')
    switch (type) {
      case 'anthropic':
      case 'claude-subscription':
        return 'anthropic'
      case 'openai':
      case 'chatgpt-subscription':
      case 'grok-subscription':
        return 'gpt'
      case 'openrouter':
      case 'openai-compatible':
        // Aggregators serve every family; the model name is the only signal.
        return modelLooksClaude ? 'anthropic' : 'gpt'
      default:
        // Unknown key: legacy prefix heuristic, then model name, then GPT.
        if (provider.startsWith('anthropic') || modelLooksClaude) return 'anthropic'
        return 'gpt'
    }
  }

  /**
   * Whether earlier turns' reasoning is resent as prompt input: Anthropic
   * models keep prior thinking blocks; OpenAI-style backends drop reasoning
   * from earlier turns, so their recorded reasoning tokens are not context.
   */
  resendsReasoning(provider: string, model?: string): boolean {
    return this.resolveTokenizer(provider, model) === 'anthropic'
  }

  /**
   * Count tokens for a given text. `provider` is a ProviderType, a provider
   * settings key, or a display name — see resolveTokenizer.
   */
  countTokens(text: string, provider: string, model?: string): number {
    if (!text) return 0
    return this.countWithTokenizer(text, this.resolveTokenizer(provider, model), provider)
  }

  // Many agents offer identical tools. Cache only successful counts, keyed
  // by tokenizer and the exact provider JSON. Never hold the schema itself.
  private readonly schemaTokens = new Map<string, number>()

  countToolSchemaTokens(json: string, provider: string): number {
    const tokenizer = this.resolveTokenizer(provider)
    const key = tokenizer + createHash('sha256').update(json).digest('base64')
    const hit = this.schemaTokens.get(key)
    if (hit !== undefined) return hit
    return this.countWithTokenizer(json, tokenizer, provider, key)
  }

  /** Keep tokenizer selection stable when measurement is deferred. */
  bindTokenizer(provider: string, model?: string): (text: string) => number {
    const tokenizer = this.resolveTokenizer(provider, model)
    return (text) => text ? this.countWithTokenizer(text, tokenizer, provider) : 0
  }

  private countWithTokenizer(text: string, tokenizer: TokenizerFamily, provider: string, schemaKey?: string): number {
    try {
      const tokens = tokenizer === 'anthropic'
        ? countWithLongRunsEstimated(text, anthropicCountTokens)
        : countWithLongRunsEstimated(text, (t) => gptTokenizer().countTokens(t))
      if (schemaKey) {
        if (this.schemaTokens.size >= 512) this.schemaTokens.clear()
        this.schemaTokens.set(schemaKey, tokens)
      }
      return tokens
    } catch (err) {
      console.warn(`[TokenCounter] Error counting tokens for provider ${provider}:`, err)
      // Fallback to rough estimate: ~4 characters per token
      return Math.ceil(text.length / 4)
    }
  }

  /**
   * Count tokens for a list of messages (chat history)
   */
  countMessagesTokens(messages: Array<{ role: string; content: any }>, provider: string, model?: string): number {
    let total = 0

    for (const msg of messages) {
      // Add role tokens (roughly 4 tokens per message for role formatting)
      total += 4

      // Count content tokens
      if (typeof msg.content === 'string') {
        total += this.countTokens(msg.content, provider, model)
      } else if (Array.isArray(msg.content)) {
        // Content blocks (like tool_use, tool_result, etc.)
        for (const block of msg.content) {
          if (block.type === 'text' && block.text) {
            total += this.countTokens(block.text, provider, model)
          } else if (block.type === 'tool_use') {
            total += this.countTokens(JSON.stringify(block.input), provider, model)
            total += this.countTokens(block.name, provider, model)
          } else if (block.type === 'tool_result') {
            total += this.countTokens(String(block.content), provider, model)
          }
        }
      }
    }

    return total
  }

  /**
   * Get the context limit for a model (in tokens)
   * Returns conservative estimates
   */
  getModelContextLimit(provider: string, model: string): number {
    // Anthropic models
    if (provider === 'anthropic') {
      if (model.includes('opus')) return 200000
      if (model.includes('sonnet')) return 200000
      if (model.includes('haiku')) return 200000
      return 200000 // Default for Anthropic
    }

    // OpenAI models
    if (provider === 'openai' || provider.includes('gpt')) {
      if (model.includes('gpt-4-turbo')) return 128000
      if (model.includes('gpt-4')) return 8192
      if (model.includes('gpt-3.5-turbo-16k')) return 16384
      if (model.includes('gpt-3.5')) return 4096
      return 8192 // Default
    }

    // Default fallback
    return 100000
  }

  /**
   * Calculate the recommended compaction threshold (80% of context limit)
   */
  getRecommendedCompactionThreshold(provider: string, model: string): number {
    const contextLimit = this.getModelContextLimit(provider, model)
    return Math.floor(contextLimit * 0.8)
  }

  /**
   * Fast token estimate using character length.
   * Accuracy: ±10% for English text, good enough for threshold checks.
   * Cost: O(n) string length reads, no WASM, no allocations.
   */
  estimateMessagesTokens(messages: Array<{ role: string; content: any }>): number {
    return this.estimateMessagesTokensSplit(messages).estimated
  }

  /** For the session's projected history, which replaces the array on rewrites. */
  estimateAppendOnlyMessagesTokens(messages: LLMMessage[]): number {
    const previous = this.requestMessageChars.get(messages)
    const prefix = previous && previous.length <= messages.length ? previous : undefined
    if (prefix?.length === messages.length) return charsToTokens(prefix.totalChars, prefix.mediaChars)
    const suffix = this.measureMessageChars(messages, prefix?.length ?? 0)
    const totalChars = (prefix?.totalChars ?? 0) + suffix.totalChars
    const mediaChars = (prefix?.mediaChars ?? 0) + suffix.mediaChars
    this.requestMessageChars.set(messages, { length: messages.length, totalChars, mediaChars })
    return charsToTokens(totalChars, mediaChars)
  }

  /**
   * estimateMessagesTokens, with thinking taken from the API where it was
   * recorded: an assistant message whose loop row (`seq`) reported reasoning
   * tokens counts those, in `reported`, instead of the char estimate of the
   * (often summarized) thinking text the session holds. `estimated` is the
   * char-based rest.
   */
  estimateMessagesTokensSplit(
    messages: Array<{ role: string; content: any; seq?: number }>,
    reasoningBySeq?: ReadonlyMap<number, number>
  ): { estimated: number; reported: number } {
    const { totalChars, mediaChars, reported } = this.measureMessageChars(messages, 0, reasoningBySeq)
    return { estimated: charsToTokens(totalChars, mediaChars), reported }
  }

  private measureMessageChars(
    messages: Array<{ role: string; content: any; seq?: number }>,
    start: number,
    reasoningBySeq?: ReadonlyMap<number, number>
  ): { totalChars: number; mediaChars: number; reported: number } {
    let totalChars = 0
    // Binary payloads (data URIs, base64 audio) are counted separately: they
    // are ~30× less token-dense than prose, so folding them into totalChars
    // would inflate a single 2MB image to ~570k tokens and make the
    // auto-compact gate fire forever. See MEDIA_CHARS_PER_TOKEN.
    let mediaChars = 0
    let reported = 0

    for (let i = start; i < messages.length; i++) {
      const msg = messages[i]
      totalChars += 16 // role overhead ~4 tokens × ~4 chars
      if (typeof msg.content === 'string') {
        totalChars += msg.content.length
      } else if (Array.isArray(msg.content)) {
        const reasoning = msg.role === 'assistant' && msg.seq !== undefined ? reasoningBySeq?.get(msg.seq) : undefined
        const useReported = reasoning !== undefined && reasoning > 0 &&
          msg.content.some((b: { type?: string }) => b.type === 'thinking')
        if (useReported) reported += reasoning
        for (const block of msg.content) {
          if (block.type === 'text' && block.text) {
            totalChars += block.text.length
          } else if (block.type === 'tool_use') {
            totalChars += (block.name?.length ?? 0)
            totalChars += estimateObjectChars(block.input)
          } else if (block.type === 'tool_result') {
            totalChars += String(block.content ?? '').length
          } else if (block.type === 'thinking') {
            if (useReported) continue
            // Reasoning text is real context on the next turn, and preserved
            // reasoning_details (encrypted blobs) are round-tripped verbatim.
            totalChars += (block.thinking?.length ?? 0)
            if (block.reasoning_details) {
              totalChars += estimateObjectChars(block.reasoning_details)
            }
          } else if (block.type === 'image_url') {
            mediaChars += (block.image_url?.url?.length ?? 0)
          } else if (block.type === 'input_audio') {
            mediaChars += (block.input_audio?.data?.length ?? 0)
            totalChars += (block.input_audio?.format?.length ?? 0)
          } else if (block.type === 'video_url') {
            mediaChars += (block.video_url?.url?.length ?? 0)
          } else if (block.type === 'file_ref' && block.file_ref) {
            // A reference the request may resolve to media. An image costs
            // about the same whatever its file size (providers tile it); audio
            // and video by their base64 size, as inline blocks are counted.
            const ref = block.file_ref
            const kind = ref.deleted ? undefined : mediaKindOfMime(ref.mime_type)
            if (kind === 'image') mediaChars += IMAGE_REF_TOKENS * MEDIA_CHARS_PER_TOKEN
            else if (kind) mediaChars += Math.ceil((ref.size ?? 0) * 4 / 3)
            else totalChars += ref.path.length + 16
          }
        }
      }
    }
    return { totalChars, mediaChars, reported }
  }
}

/** Round once after accumulating the full text and media character counts. */
function charsToTokens(totalChars: number, mediaChars: number): number {
  return Math.ceil(totalChars / 3.5) + Math.ceil(mediaChars / MEDIA_CHARS_PER_TOKEN)
}

/**
 * Chars of base64/data-URI payload per token. Multimodal models tokenize
 * images/audio by patches, not by characters: a ~1024×1024 JPEG is ~1-1.5k
 * tokens but ~140k base64 chars (~100 chars/token). Deliberately on the high
 * side of real cost — over-estimating compacts earlier, which is safe — while
 * staying far away from the pathological chars/3.5 figure that would treat one
 * pasted screenshot as an entire context window.
 */
const MEDIA_CHARS_PER_TOKEN = 100

/** Tokens an image reference is estimated at: about one 1-megapixel image on Claude or GPT. */
const IMAGE_REF_TOKENS = 1_600

/**
 * Estimate the character length of an object without JSON.stringify allocation.
 */
function estimateObjectChars(obj: unknown): number {
  if (obj == null) return 4
  // +2 for the surrounding JSON quotes; escape sequences add more, so this is
  // still a floor (deliberately — under-counting inputs is what we're fixing).
  if (typeof obj === 'string') return obj.length + 2
  if (typeof obj === 'number' || typeof obj === 'boolean') return 5
  if (Array.isArray(obj)) {
    let sum = 2
    for (const item of obj) sum += estimateObjectChars(item) + 1
    return sum
  }
  if (typeof obj === 'object') {
    let sum = 2
    for (const key of Object.keys(obj as Record<string, unknown>)) {
      sum += key.length + estimateObjectChars((obj as Record<string, unknown>)[key]) + 2
    }
    return sum
  }
  return 10
}

// Singleton instance
let instance: TokenCounterService | null = null

export function getTokenCounterService(): TokenCounterService {
  if (!instance) {
    instance = new TokenCounterService()
  }
  return instance
}
