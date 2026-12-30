/**
 * How much memory a model needs and which context fits. Pure: the daemon and
 * the clients use the same numbers. The constants were checked against the
 * buffer sizes llama.cpp b13663 reports for 14 models of 10 architectures.
 */
import type { GgufFacts, KvCacheType, LocalHardware, LocalModelOptions, ModelFit } from '../types/local-models.types'

const MIB = 1024 * 1024

/** What the catalog's GGUF reader finds beyond the facts it shows. Without them the estimate is higher, or `unknown`. */
export interface MemoryFacts extends GgufFacts {
  /** Values the KV cache holds for each token, over the layers that keep the whole context. */
  kvWidth?: number
  /** The same over the layers with a sliding window. */
  slidingKvWidth?: number
  /** Recurrent state of one request. */
  stateBytes?: number
  /** Part of the file that the engine reads from disk when it needs it. */
  onDiskBytes?: number
}

export interface FitInput {
  facts: MemoryFacts
  /** The model's files, all shards. */
  sizeBytes: number
  /** The files loaded with it: vision projector and draft head. */
  sidecarBytes?: number
  /** The model drafts with the head inside its own file. */
  builtInDraft?: boolean
  /** Tokens each request can use. */
  context: number
  kvCache: KvCacheType
  /** Requests at the same time; the engine's context is `context` times this. */
  parallel: number
  /** The owner's `cache-ram` for this model, MiB. */
  cacheRamMib?: number
  hardware: LocalHardware
}

/** Bytes of one KV value. The quantized types store blocks of 32 values with a scale. */
const KV_VALUE_BYTES: Record<KvCacheType, number> = { f16: 2, q8_0: 34 / 32, q4_0: 18 / 32 }
/** The batch the engine computes at a time (its default); a sliding window keeps this much more. */
const BATCH = 512
const CELL_STEP = 256
/**
 * Compute buffers (350 to 1000 MiB measured, most of it the output of one
 * batch), and the output weights that some models have a second time on the GPU.
 */
const COMPUTE_BYTES = 1280 * MIB
/** They grow with the context by the attention masks, on the GPU and on the CPU. */
const COMPUTE_BYTES_PER_TOKEN = 2 * BATCH * 2
/** Compute buffers of a projector or a draft head. */
const SIDECAR_COMPUTE_BYTES = 512 * MIB

/** RAM the engine may keep finished prompts in, MiB. Its default of 8 GiB is too much for a small machine. */
export function cacheRamMib(ramBytes: number): number {
  return Math.round(Math.min(8192, Math.max(256, ramBytes / 16 / MIB)))
}

/** The owner's own `cache-ram`; undefined when there is none, or it has no bound (-1). */
export function cacheRamOf(advanced: LocalModelOptions['advanced']): number | undefined {
  const mib = Number(advanced?.find(({ key }) => key === 'cache-ram')?.value ?? -1)
  return mib >= 0 ? mib : undefined
}

/** The prompt cache counts against the owner's limit only: the machine's own number leaves room for it. */
function cacheBytes({ cacheRamMib: own, hardware: { limitBytes } }: Pick<FitInput, 'cacheRamMib' | 'hardware'>): number {
  return limitBytes === undefined ? 0 : (own ?? cacheRamMib(limitBytes)) * MIB
}

const CONTEXTS = [131072, 65536, 32768]
const DEFAULT_MAX_CONTEXT = 65536
/** A default agent's instructions and tools take about 12k; the rest is for its work. */
const MIN_CONTEXT = 32768

/** Bytes the context takes; undefined when the facts do not say. */
function contextBytes({ facts, context, kvCache, parallel }: FitInput): number | undefined {
  let width = facts.kvWidth
  if (width === undefined) {
    const { blockCount, embeddingLength, headCount } = facts
    if (!blockCount || !embeddingLength || !headCount) return undefined
    const headSize = embeddingLength / headCount
    width = blockCount * (facts.headCountKv ?? headCount) * ((facts.keyLength ?? headSize) + (facts.valueLength ?? headSize))
  }
  const window = Math.min(context, Math.ceil(((facts.slidingWindow ?? context) + BATCH) / CELL_STEP) * CELL_STEP)
  const values = width * context + (facts.slidingKvWidth ?? 0) * window
  return (values * KV_VALUE_BYTES[kvCache] + (facts.stateBytes ?? 0)) * parallel
}

export function estimateFit(input: FitInput): ModelFit {
  const { facts, sizeBytes, sidecarBytes = 0, context, hardware } = input
  const kv = contextBytes(input)
  if (!(sizeBytes > 0) || kv === undefined || !Number.isFinite(kv)) return { verdict: 'unknown', bytes: 0, context }
  const bytes = Math.round(
    Math.max(sizeBytes - (facts.onDiskBytes ?? 0), 0) + kv
    + COMPUTE_BYTES + COMPUTE_BYTES_PER_TOKEN * context
    + (sidecarBytes > 0 ? sidecarBytes + SIDECAR_COMPUTE_BYTES : 0)
    + (input.builtInDraft ? SIDECAR_COMPUTE_BYTES : 0)
    + cacheBytes(input),
  )
  return { verdict: verdictOf(bytes, cacheBytes(input), hardware), bytes, context }
}

/** On the fast device in full; `cache` of `bytes` is in RAM. */
function isFast(bytes: number, cache: number, { usableBytes, limitBytes = Infinity }: LocalHardware): boolean {
  return bytes - cache <= usableBytes && bytes <= limitBytes
}

function verdictOf(bytes: number, cache: number, hardware: LocalHardware): ModelFit['verdict'] {
  const { usableBytes, backend, unifiedMemory, ramBytes, limitBytes = Infinity } = hardware
  if (isFast(bytes, cache, hardware)) return backend === 'cpu' ? 'slow' : 'fits'
  // Unified memory and the CPU have no second pool to put the rest in.
  if (backend === 'cpu' || unifiedMemory) return 'too-large'
  return bytes <= Math.min(usableBytes + ramReserve(ramBytes), limitBytes) ? 'slow' : 'too-large'
}

/** RAM a model can use next to a GPU: a quarter, at least 4 GiB, stays for the system. */
export function ramReserve(ramBytes: number): number {
  return Math.max(0, ramBytes - Math.max(ramBytes / 4, 4 * 1024 * MIB))
}

/**
 * The context a model gets when the owner sets none: the largest that fits, up
 * to `max`. Never below 32k when the model allows it, so the result may not fit.
 */
export function automaticContext(input: Omit<FitInput, 'context'>, max = DEFAULT_MAX_CONTEXT): number {
  const trained = input.facts.contextLength ?? MIN_CONTEXT
  const fits = CONTEXTS.find((context) => {
    if (context > max || context > trained) return false
    const { bytes } = estimateFit({ ...input, context })
    return bytes > 0 && isFast(bytes, cacheBytes(input), input.hardware)
  })
  return Math.min(trained, Math.max(fits ?? 0, MIN_CONTEXT))
}
