import { describe, expect, it } from 'vitest'
import { readGgufFacts, readGgufHeader, type ReadRange } from '../../../src/main/local-models/catalog/gguf'
import { claimedArray, gguf, LLAMA_KEYS, text, texts, u32, u32s } from './catalog-fixture'

function reader(file: Uint8Array): { read: ReadRange; bytes: () => number } {
  let bytes = 0
  return {
    read: async (offset, length) => {
      const part = file.subarray(offset, offset + length)
      bytes += part.length
      return part
    },
    bytes: () => bytes,
  }
}

const facts = (file: Uint8Array) => readGgufFacts(reader(file).read)

describe('readGgufFacts', () => {
  it('reads the facts of the model, also after a vocabulary larger than a chunk', async () => {
    const file = gguf({
      ...LLAMA_KEYS,
      'tokenizer.ggml.tokens': texts(Array.from({ length: 20_000 }, (_, i) => `token-${i}`)),
      'tokenizer.ggml.token_type': u32s(Array.from({ length: 20_000 }, () => 1)),
      'tokenizer.chat_template': text('{% if tools %}{{ tools }}{% endif %}<think>'),
    }, { tensors: [{ name: 'token_embd.weight', dimensions: [4096, 100], type: 1 }] })
    expect(await facts(file)).toMatchObject({
      architecture: 'llama', contextLength: 131072, blockCount: 32, embeddingLength: 4096,
      headCount: 32, headCountKv: 8, tools: true, reasoning: true, parameterCount: 409_600,
      kvWidth: 32 * 8 * 256,
    })
  })

  it('stops before the vocabulary on request', async () => {
    const file = gguf({ ...LLAMA_KEYS, 'tokenizer.ggml.tokens': texts(Array.from({ length: 50_000 }, (_, i) => `token-${i}`)) })
    const source = reader(file)
    const header = await readGgufHeader(source.read, { stopAtTokenizer: true })
    expect(header.complete).toBe(false)
    expect(header.metadata.get('llama.block_count')).toBe(32)
    expect(source.bytes()).toBeLessThanOrEqual(64 * 1024)
  })

  it('counts only the layers with attention', async () => {
    const heads = [0, 0, 8, 0, 0, 8]
    const found = await facts(gguf({
      ...LLAMA_KEYS, 'general.architecture': text('lfm2'), 'lfm2.block_count': u32(6), 'lfm2.embedding_length': u32(2048),
      'lfm2.attention.head_count': u32(32), 'lfm2.attention.head_count_kv': u32s(heads), 'lfm2.shortconv.l_cache': u32(3),
    }))
    expect(found.kvWidth).toBe(2 * 8 * 128)
    expect(found.stateBytes).toBeGreaterThan(0)
  })

  it('finds the lookup table that stays on disk', async () => {
    const found = await facts(gguf(LLAMA_KEYS, { tensors: [{ name: 'per_layer_token_embd.weight', dimensions: [1024, 8 * 1024 * 1024], type: 2 }] }))
    expect(found.onDiskBytes).toBe(1024 * 8 * 1024 * 1024 / 32 * 18)
  })

  it('finds a draft head inside the model', async () => {
    const tensor = (name: string) => ({ tensors: [{ name, dimensions: [8, 8], type: 1 }] })
    expect((await facts(gguf(LLAMA_KEYS, tensor('blk.40.nextn.eh_proj.weight')))).draftHead).toBe(true)
    // The metadata can name draft layers that the file leaves out.
    expect((await facts(gguf({ ...LLAMA_KEYS, 'llama.nextn_predict_layers': u32(1) }, tensor('blk.40.attn_q.weight')))).draftHead).toBeUndefined()
  })

  it.each([
    ['another file', gguf(LLAMA_KEYS, { magic: 1 })],
    ['another version', gguf(LLAMA_KEYS, { version: 1 })],
    ['an empty file', new Uint8Array(0)],
    ['a header that is cut off', gguf(LLAMA_KEYS).subarray(0, 120)],
    ['more keys than it holds', gguf(LLAMA_KEYS, { keyCount: 60_000 })],
    ['too many keys', gguf(LLAMA_KEYS, { keyCount: 1e9 })],
    ['too many tensors', gguf(LLAMA_KEYS, { tensorCount: 1e9 })],
    ['a nested array', gguf({ list: claimedArray(9, 1) })],
    ['an unknown type', gguf({ odd: { type: 99, write: () => undefined } })],
    ['an endless array', gguf({ list: claimedArray(4, 2n ** 50n) })],
    ['an endless list of texts', gguf({ list: claimedArray(8, 2n ** 40n) })],
    ['an impossible length', gguf({ list: claimedArray(4, 2n ** 63n) })],
    ['a text longer than the file may be', gguf({ 'general.architecture': { type: 8, write: (out) => out.u64(2 ** 40) } })],
  ])('refuses %s', async (_, file) => {
    await expect(facts(file)).rejects.toMatchObject({ name: 'GgufError' })
  })
})
