/**
 * How much memory a model's context takes, from its GGUF metadata. Follows
 * llama.cpp b13663 (load_hparams, src/models/*.cpp). Where a model saves
 * memory in a way this file does not know, the result is higher than the truth.
 */
import type { MemoryFacts } from '../../../shared/local-models/fit'

export type GgufMetadata = Map<string, string | number | boolean | (number | boolean)[]>

/** The engine's limit (LLAMA_MAX_LAYERS). */
const MAX_LAYERS = 512

/**
 * Sliding-window architectures whose files can lack the pattern: every n-th
 * layer has full attention, the last of each group or (`first`) the first.
 */
const SLIDING_PATTERN: Record<string, { every: number; first?: boolean; window?: number }> = {
  'afmoe': { every: 4 },
  'cohere2': { every: 4 },
  'cohere2moe': { every: 4, first: true },
  'ergo': { every: 4 },
  'exaone-moe': { every: 4, window: 128 },
  'exaone4': { every: 4 },
  'gemma2': { every: 2, window: 4096 },
  'gemma3': { every: 6 },
  'gemma3n': { every: 5 },
  'gpt-oss': { every: 2 },
  'laguna': { every: 4, first: true },
  'limite': { every: 4 },
  'llama4': { every: 4, window: 8192 },
  'mellum': { every: 4 },
  'muse-glimmer': { every: 4 },
  'olmo2': { every: 4 },
  'plamo3': { every: 8 },
  'quark': { every: 4 },
  'ricursive': { every: 5 },
  'smallthinker': { every: 4, first: true, window: 4096 },
}

/** Architectures where every n-th layer has attention and the others a recurrent state, with the default n. */
const ATTENTION_INTERVAL: Record<string, number> = {
  'qwen3next': 4, 'qwen35': 4, 'qwen35moe': 4, 'qwen4exp': 4, 'clover_moe': 4, 'minimax-01': 8, 'zonos3': 4,
}

/** These keep an attention cache and a recurrent state in every layer. */
const STATE_IN_EVERY_LAYER = new Set(['falcon-h1', 'zaya1', 'inkling2', 'inkling2_loop'])

const INDEX_COPIES: Record<string, number> = { 'qwen4exp': 2, 'glm5-next': 3 }

/** Recurrent state of one layer when its size is not known: larger than those of the known kinds. */
const UNKNOWN_STATE_BYTES = 4 * 1024 * 1024
const FLOAT_BYTES = 4

const positive = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined

export function memoryLayout(metadata: GgufMetadata): MemoryFacts {
  const architecture = metadata.get('general.architecture')
  if (typeof architecture !== 'string') return {}
  const get = (key: string): ReturnType<GgufMetadata['get']> => metadata.get(`${architecture}.${key}`)
  const size = (key: string): number | undefined => positive(get(key))
  /** A value that is one number or one number for each layer. */
  const perLayer = (key: string, layer: number): number | undefined => {
    const value = get(key)
    const entry = Array.isArray(value) ? value[layer] : value
    return typeof entry === 'number' && Number.isSafeInteger(entry) && entry >= 0 ? entry : undefined
  }
  const highest = (key: string): number | undefined => {
    const value = get(key)
    return Array.isArray(value) ? positive(Math.max(0, ...value.map(Number))) : positive(value)
  }

  const facts: MemoryFacts = {
    architecture,
    contextLength: size('context_length'),
    blockCount: size('block_count'),
    embeddingLength: size('embedding_length'),
    headCount: highest('attention.head_count'),
    headCountKv: highest('attention.head_count_kv'),
    keyLength: size('attention.key_length'),
    valueLength: size('attention.value_length'),
    slidingWindow: size('attention.sliding_window') ?? SLIDING_PATTERN[architecture]?.window,
    expertCount: size('expert_count'),
  }
  for (const key of Object.keys(facts) as (keyof MemoryFacts)[]) if (facts[key] === undefined) delete facts[key]

  const { blockCount, embeddingLength } = facts
  if (!blockCount || blockCount > MAX_LAYERS || !embeddingLength) return facts

  // The draft layers at the end have no cache of their own in the main context.
  const layers = blockCount - Math.min(size('nextn_predict_layers') ?? 0, blockCount - 1)
  const headSize = facts.headCount ? embeddingLength / (perLayer('attention.head_count', 0) || facts.headCount) : 0
  const keySize = facts.keyLength ?? headSize
  const valueSize = facts.valueLength ?? headSize
  const slidingKeySize = size('attention.key_length_swa') ?? keySize
  const slidingValueSize = size('attention.value_length_swa') ?? valueSize
  // Sparse attention has a second cache with one key head, for some with pooled copies of the keys.
  const indexSize = (size('attention.indexer.key_length') ?? 0) * (INDEX_COPIES[architecture] ?? (get('attention.indexer.kpool') ? 3 : 1))

  const recurrentLayers = get('attention.recurrent_layers')
  const interval = size('full_attention_interval') ?? ATTENTION_INTERVAL[architecture]
  const isRecurrent = (layer: number): boolean => {
    if (perLayer('attention.head_count_kv', layer) === 0) return true
    if (!(architecture in ATTENTION_INTERVAL)) return false
    if (Array.isArray(recurrentLayers)) return Boolean(recurrentLayers[layer])
    return (layer + 1) % interval !== 0
  }

  const pattern = get('attention.sliding_window_pattern')
  const isSliding = (layer: number): boolean => {
    if (!facts.slidingWindow) return false
    if (Array.isArray(pattern)) return Boolean(pattern[layer])
    const known = SLIDING_PATTERN[architecture]
    if (!known) return false
    const every = positive(pattern) ?? known.every
    return known.first ? layer % every !== 0 : layer % every < every - 1
  }

  /** How often a layer has a cache: some models run a group of layers more than once. */
  const passes = (layer: number): number => {
    const loops = size('num_loops') ?? 1
    const [start, end, count] = [size('loop.start'), size('loop.end'), size('loop.count')]
    return start !== undefined && end !== undefined && count !== undefined && layer >= start && layer < end ? count : loops
  }

  // The last layers of these read the cache of an earlier layer.
  const withCache = architecture === 'gemma3n' ? Math.min(20, layers) : layers - Math.min(size('attention.shared_kv_layers') ?? 0, layers)

  let kvWidth = 0
  let slidingKvWidth = 0
  let states = 0
  for (let layer = 0; layer < layers; layer++) {
    const recurrent = isRecurrent(layer)
    if (recurrent || STATE_IN_EVERY_LAYER.has(architecture)) states += passes(layer)
    if (recurrent || layer >= withCache) continue
    const heads = perLayer('attention.head_count_kv', layer) ?? perLayer('attention.head_count', layer)
    if (heads === undefined) return facts
    if (isSliding(layer)) slidingKvWidth += heads * (slidingKeySize + slidingValueSize) * passes(layer)
    else kvWidth += (heads * (keySize + valueSize) + indexSize) * passes(layer)
  }
  if (kvWidth + slidingKvWidth + states === 0) return facts
  facts.kvWidth = kvWidth
  if (slidingKvWidth) facts.slidingKvWidth = slidingKvWidth
  if (states) facts.stateBytes = states * stateBytes()
  return facts

  /** Bytes of one layer's recurrent state. */
  function stateBytes(): number {
    const history = (size('shortconv.l_cache') ?? 0) - 1
    if (history > 0 && String(architecture).startsWith('lfm')) return embeddingLength! * history * FLOAT_BYTES
    if (history > 0 && String(architecture).startsWith('inkling2')) {
      return 2 * ((facts.headCountKv ?? facts.headCount ?? 0) * keySize + embeddingLength!) * history * FLOAT_BYTES
    }
    const [kernel, inner, state] = [size('ssm.conv_kernel'), size('ssm.inner_size'), size('ssm.state_size')]
    if (!kernel || !inner || !state) return UNKNOWN_STATE_BYTES
    const width = (size('ssm.group_count') ?? 0) * state
    if (architecture === 'nemochonk') return ((kernel - 1) * (width + 3 * (width + inner)) + width * state) * FLOAT_BYTES
    return ((kernel - 1) * (inner + 2 * width) + state * inner) * FLOAT_BYTES
  }
}
