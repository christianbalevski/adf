/**
 * Reads the facts the catalog needs from a GGUF header (versions 2 and 3).
 * The files come from strangers: every size and count is checked before it is
 * used, and the reader never asks for more than MAX_HEADER_BYTES.
 */
import type { MemoryFacts } from '../../../shared/local-models/fit'
import { memoryLayout, type GgufMetadata } from './memory-layout'

/** Reads `length` bytes at `offset`; fewer at the end of the file. */
export type ReadRange = (offset: number, length: number) => Promise<Uint8Array>

export class GgufError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GgufError'
  }
}

const MAGIC = 0x46554747 // "GGUF"
const FIRST_CHUNK = 64 * 1024
const MAX_CHUNK = 8 * 1024 * 1024
const MAX_HEADER_BYTES = 256 * 1024 * 1024
const MAX_KEYS = 65_536
const MAX_TENSORS = 262_144
const MAX_KEY_BYTES = 65_535
const MAX_TEXT_BYTES = 2 * 1024 * 1024
/** Arrays up to this length are kept: per-layer values. The engine allows 512 layers. */
const MAX_KEPT_ELEMENTS = 1024
const MAX_KEPT_IN_TOTAL = 65_536
const MAX_DIMENSIONS = 8

const STRING = 8
const ARRAY = 9
/** Bytes of a value, by GGUF type: u8 i8 u16 i16 u32 i32 f32 bool, (string, array), u64 i64 f64. */
const VALUE_BYTES = [1, 1, 2, 2, 4, 4, 4, 1, 0, 0, 8, 8, 8]

/** Block length and bytes of the tensor types a lookup table can have, by ggml type. */
const BLOCKS: Record<number, [length: number, bytes: number]> = {
  0: [1, 4], 1: [1, 2], 2: [32, 18], 3: [32, 20], 6: [32, 22], 7: [32, 24], 8: [32, 34],
  10: [256, 84], 11: [256, 110], 12: [256, 144], 13: [256, 176], 14: [256, 210],
  16: [256, 66], 17: [256, 74], 18: [256, 98], 20: [32, 18], 21: [256, 110], 22: [256, 82], 23: [256, 136], 30: [1, 2],
}

/** The engine leaves this tensor on disk when it is larger than LAZY_MIN_BYTES (llama.cpp TENSOR_READ_LAZY). */
const LAZY_TENSOR = 'per_layer_token_embd.weight'
const DRAFT_TENSOR = /^blk\.\d+\.nextn\.eh_proj\.weight$/
const LAZY_MIN_BYTES = 4 * 1024 ** 3

/** A forward-only view of the file: holds one chunk, skips without reading. */
class Reader {
  private chunk: Uint8Array = new Uint8Array(0)
  private view: DataView = new DataView(new ArrayBuffer(0))
  private chunkStart = 0
  private position = 0
  private nextChunk = FIRST_CHUNK

  constructor(private readonly read: ReadRange) {}

  private async need(bytes: number): Promise<number> {
    const at = this.position - this.chunkStart
    if (at + bytes <= this.chunk.length) return at
    if (this.position + bytes > MAX_HEADER_BYTES) throw new GgufError('The GGUF header is too large.')
    const chunk = await this.read(this.position, Math.max(bytes, this.nextChunk))
    if (chunk.length < bytes) throw new GgufError('The GGUF header is cut off.')
    this.nextChunk = Math.min(this.nextChunk * 2, MAX_CHUNK)
    this.chunk = chunk
    this.view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    this.chunkStart = this.position
    return 0
  }

  async u32(): Promise<number> {
    const at = await this.need(4)
    this.position += 4
    return this.view.getUint32(at, true)
  }

  /** A length or count. */
  async u64(): Promise<number> {
    const at = await this.need(8)
    this.position += 8
    const value = Number(this.view.getBigUint64(at, true))
    if (!Number.isSafeInteger(value)) throw new GgufError('The GGUF header has an impossible size.')
    return value
  }

  async count(max: number, what: string): Promise<number> {
    const value = await this.u64()
    if (value > max) throw new GgufError(`The GGUF header has too many ${what}.`)
    return value
  }

  async number(type: number): Promise<number | boolean> {
    const at = await this.need(VALUE_BYTES[type])
    this.position += VALUE_BYTES[type]
    switch (type) {
      case 0: return this.view.getUint8(at)
      case 1: return this.view.getInt8(at)
      case 2: return this.view.getUint16(at, true)
      case 3: return this.view.getInt16(at, true)
      case 4: return this.view.getUint32(at, true)
      case 5: return this.view.getInt32(at, true)
      case 6: return this.view.getFloat32(at, true)
      case 7: return this.view.getUint8(at) !== 0
      case 10: return Number(this.view.getBigUint64(at, true))
      case 11: return Number(this.view.getBigInt64(at, true))
      default: return this.view.getFloat64(at, true)
    }
  }

  async text(max: number): Promise<string> {
    const length = await this.u64()
    if (length > max) throw new GgufError('The GGUF header has a text that is too long.')
    const at = await this.need(length)
    this.position += length
    return new TextDecoder().decode(this.chunk.subarray(at, at + length))
  }

  skip(bytes: number): void {
    this.position += bytes
    if (this.position > MAX_HEADER_BYTES) throw new GgufError('The GGUF header is too large.')
  }

  /** Skips strings. Their lengths lie between them, so all of them are read, a chunk at a time. */
  async skipTexts(count: number): Promise<void> {
    if (count * 8 > MAX_HEADER_BYTES) throw new GgufError('The GGUF header is too large.')
    for (let left = count; left > 0;) {
      let at = await this.need(8)
      // Synchronous while the lengths are in the chunk: a vocabulary has hundreds of thousands of texts.
      while (left > 0 && at + 8 <= this.chunk.length) {
        const length = this.view.getUint32(at, true) + this.view.getUint32(at + 4, true) * 2 ** 32
        this.skip(8 + length)
        at += 8 + length
        left--
      }
    }
  }
}

export interface GgufHeader {
  metadata: GgufMetadata
  /** False when reading stopped at the tokenizer: no chat template and no tensors. */
  complete: boolean
  /** Values in the tensors of this file. */
  parameters: number
  /** Bytes of this file that the engine leaves on disk. */
  onDiskBytes: number
  /** This file has the input layer of an MTP draft head, by which the engine knows one. */
  draftHead: boolean
}

/**
 * `stopAtTokenizer` ends the reading before the vocabulary, which is most of
 * the header, when the facts of the model came before it.
 */
export async function readGgufHeader(read: ReadRange, options: { stopAtTokenizer?: boolean } = {}): Promise<GgufHeader> {
  const reader = new Reader(read)
  const metadata: GgufMetadata = new Map()
  const header: GgufHeader = { metadata, complete: false, parameters: 0, onDiskBytes: 0, draftHead: false }

  if (await reader.u32() !== MAGIC) throw new GgufError('The file is not a GGUF file.')
  const version = await reader.u32()
  if (version !== 2 && version !== 3) throw new GgufError(`GGUF version ${version} is not supported.`)
  const tensors = await reader.count(MAX_TENSORS, 'tensors')
  const keys = await reader.count(MAX_KEYS, 'keys')

  let kept = 0
  for (let i = 0; i < keys; i++) {
    const key = await reader.text(MAX_KEY_BYTES)
    if (options.stopAtTokenizer && key.startsWith('tokenizer.') && metadata.has(`${metadata.get('general.architecture')}.block_count`)) {
      return header
    }
    const type = await reader.u32()
    if (type === STRING) {
      if (key === 'general.architecture' || key.startsWith('tokenizer.chat_template')) metadata.set(key, await reader.text(MAX_TEXT_BYTES))
      else await reader.skipTexts(1)
    } else if (type === ARRAY) {
      const element = await reader.u32()
      const length = await reader.u64()
      if (element === STRING) {
        await reader.skipTexts(length)
      } else if (!VALUE_BYTES[element]) {
        throw new GgufError('The GGUF header has a nested or unknown array.')
      } else if (length > MAX_KEPT_ELEMENTS || kept + length > MAX_KEPT_IN_TOTAL) {
        reader.skip(length * VALUE_BYTES[element])
      } else {
        kept += length
        const values: (number | boolean)[] = []
        for (let n = 0; n < length; n++) values.push(await reader.number(element))
        metadata.set(key, values)
      }
    } else if (VALUE_BYTES[type]) {
      metadata.set(key, await reader.number(type))
    } else {
      throw new GgufError('The GGUF header has a value of an unknown type.')
    }
  }

  for (let i = 0; i < tensors; i++) {
    const name = await reader.text(MAX_KEY_BYTES)
    const dimensions = await reader.u32()
    if (dimensions > MAX_DIMENSIONS) throw new GgufError('The GGUF header has a tensor with too many dimensions.')
    let values = 1
    for (let n = 0; n < dimensions; n++) values *= await reader.u64()
    const type = await reader.u32()
    reader.skip(8)
    header.parameters += values
    if (DRAFT_TENSOR.test(name)) header.draftHead = true
    if (name === LAZY_TENSOR && BLOCKS[type]) {
      const bytes = values / BLOCKS[type][0] * BLOCKS[type][1]
      if (bytes > LAZY_MIN_BYTES) header.onDiskBytes += bytes
    }
  }
  header.complete = true
  return header
}

/** What a chat template shows. */
export function templateFacts(template: string | undefined): Pick<MemoryFacts, 'tools' | 'reasoning'> {
  if (!template) return {}
  return {
    tools: /\btools\b/.test(template),
    reasoning: /<think|enable_thinking|reasoning_(content|effort)|\bthinking\b|<\|channel\|?>/.test(template),
  }
}

/** The facts of a header. `others`: headers of the model's other shards. */
export function factsOf(header: GgufHeader, others: GgufHeader[] = []): MemoryFacts {
  const { metadata } = header
  const templates = [...metadata].filter(([key]) => key.startsWith('tokenizer.chat_template')).map(([, value]) => String(value))
  const facts: MemoryFacts = { ...memoryLayout(metadata), ...templateFacts(templates.join('\n')) }
  const parts = [header, ...others]
  if (parts.every((part) => part.complete)) {
    const parameters = parts.reduce((sum, part) => sum + part.parameters, 0)
    if (Number.isSafeInteger(parameters) && parameters > 0) facts.parameterCount = parameters
  }
  const onDisk = parts.reduce((sum, part) => sum + part.onDiskBytes, 0)
  if (onDisk > 0) facts.onDiskBytes = onDisk
  if (parts.some((part) => part.draftHead)) facts.draftHead = true
  return facts
}

/** The facts of one GGUF file. For a sharded model, the first shard has them; `catalog.facts` adds the others. */
export async function readGgufFacts(read: ReadRange): Promise<MemoryFacts> {
  return factsOf(await readGgufHeader(read))
}
