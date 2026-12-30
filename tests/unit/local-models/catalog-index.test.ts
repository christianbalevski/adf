import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createCatalog, type CatalogContext } from '../../../src/main/local-models/catalog'
import { TESTED_MODELS } from '../../../src/main/local-models/catalog/tested-models'
import { GIB, gguf, hardware, LLAMA_KEYS, text, u32 } from './catalog-fixture'

const HEADER = gguf({ ...LLAMA_KEYS, 'tokenizer.ggml.model': text('gpt2') })
const ctx = (usable: number, installed: string[] = []): CatalogContext => ({ hardware: hardware(usable), installed, parallel: 1 })

const info = (id: string, extra: object = {}): object => ({
  id, pipeline_tag: 'text-generation', downloads: 5, likes: 2, gated: false,
  siblings: [{ rfilename: 'M-Q4_K_M.gguf' }], cardData: { license: 'apache-2.0' },
  gguf: { architecture: 'llama', context_length: 131072, total: 8e9, chat_template: '{{ tools }}' }, ...extra,
})
const file = (path: string, gib: number): object => ({ type: 'file', path, size: gib * GIB })
const TREE = [file('M-BF16.gguf', 16), file('M-Q8_0.gguf', 8), file('M-Q4_K_M.gguf', 5), file('M-Q2_K.gguf', 3)]

/** Hugging Face with the given answers by path; the path with its query comes first. */
function catalog(answers: Record<string, unknown>, header = HEADER) {
  const urls: string[] = []
  const fetchMock = (async (url: string) => {
    urls.push(url)
    const { pathname } = new URL(url)
    if (pathname.includes('/resolve/')) return new Response(header.slice(), { status: 206 })
    const answer = answers[pathname]
    return answer === undefined ? new Response('', { status: 404 }) : Response.json(typeof answer === 'function' ? answer(new URL(url)) : answer)
  }) as unknown as typeof fetch
  return { urls, ...createCatalog({ fetch: fetchMock, getToken: () => undefined }) }
}

describe('catalog.detail', () => {
  const answers = { '/api/models/org/M-GGUF': info('org/M-GGUF'), '/api/models/org/M-GGUF/tree/main': TREE }

  it('lists the files with a fit, and recommends the largest up to 8 bits that fits', async () => {
    const detail = await catalog(answers).detail('org/M-GGUF', ctx(12, ['org/m-gguf:q2_k']))
    expect(detail.files.map(({ model, fit, recommended, installed }) => [model, fit.verdict, recommended, installed])).toEqual([
      ['org/M-GGUF:BF16', 'too-large', false, false],
      ['org/M-GGUF:Q8_0', 'too-large', false, false],
      ['org/M-GGUF:Q4_K_M', 'fits', true, false],
      ['org/M-GGUF:Q2_K', 'fits', false, true],
    ])
    expect(detail).toMatchObject({ name: 'M', owner: 'org', licence: 'apache-2.0', gated: false, tested: false, sidecars: [], facts: { architecture: 'llama', tools: true } })
    expect(detail.fit?.context).toBe(32768)
  })

  it('does not recommend 16 bits when they fit, or anything when nothing fits', async () => {
    const recommended = async (usable: number) => (await catalog(answers).detail('org/M-GGUF', ctx(usable))).files.find((entry) => entry.recommended)?.quant
    expect(await recommended(64)).toBe('Q8_0')
    expect(await recommended(4)).toBeUndefined()
  })

  it('recommends the same next to a graphics card when a memory limit leaves room for the prompt cache', async () => {
    const card = { backend: 'vulkan', unifiedMemory: false, ramBytes: 64 * GIB } as const
    for (const limitGib of [undefined, 30, 60]) {
      const machine = hardware(12, { ...card, ...(limitGib && { limitBytes: limitGib * GIB }) })
      const { files } = await catalog(answers).detail('org/M-GGUF', { ...ctx(12), hardware: machine })
      expect(files.find((entry) => entry.recommended)?.quant, String(limitGib)).toBe('Q4_K_M')
    }
  })

  it('does not count a table that stays on disk, for a model in one file', async () => {
    const header = gguf({
      'general.architecture': text('qwen4exp'), 'qwen4exp.block_count': u32(32), 'qwen4exp.embedding_length': u32(4096),
      'qwen4exp.attention.head_count': u32(32), 'qwen4exp.attention.head_count_kv': u32(8), 'tokenizer.ggml.model': text('gpt2'),
    }, { tensors: [{ name: 'per_layer_token_embd.weight', dimensions: [1024, 4 * 1024 * 1024], type: 0 }] })
    const bytes = async (own: Uint8Array): Promise<number> => (await catalog(answers, own).detail('org/M-GGUF', ctx(64))).files[0].fit.bytes
    // The same model without the table in its tensors.
    const plain = gguf({
      'general.architecture': text('qwen4exp'), 'qwen4exp.block_count': u32(32), 'qwen4exp.embedding_length': u32(4096),
      'qwen4exp.attention.head_count': u32(32), 'qwen4exp.attention.head_count_kv': u32(8), 'tokenizer.ggml.model': text('gpt2'),
    })
    expect(await bytes(plain) - await bytes(header)).toBe(16 * GIB)
  })

  it('refuses a text that is no repository, without a request', async () => {
    const hub = catalog({})
    await expect(hub.detail('../../secret', ctx(16))).rejects.toMatchObject({ code: 'bad_request' })
    expect(hub.urls).toEqual([])
  })
})

describe('catalog.search', () => {
  it('leaves out what is not a chat model the engine runs', async () => {
    const page = [
      info('org/chat'),
      info('org/image', { pipeline_tag: 'text-to-image' }),
      info('org/embedding', { gguf: { architecture: 'bert' } }),
      info('org/unknown', { gguf: { architecture: 'not-a-model' } }),
      info('org/draft', { gguf: { architecture: 'dflash' }, siblings: [{ rfilename: 'dflash-M-Q8_0.gguf' }] }),
      info('org/no-files', { siblings: [{ rfilename: 'README.md' }] }),
    ]
    const { entries, cursor } = await catalog({ '/api/models': page }).search({}, ctx(16))
    expect(entries.map((entry) => entry.repo)).toEqual(['org/chat'])
    expect(cursor).toBeUndefined()
  })

  it('shows unlisted chat architectures once a newer engine is installed', async () => {
    const page = [
      info('org/chat'),
      info('org/new-chat', { gguf: { architecture: 'llama99' } }),
      info('org/new-image', { gguf: { architecture: 'paint99' }, pipeline_tag: 'text-to-image' }),
      info('org/no-kind', { gguf: { architecture: 'paint99' }, pipeline_tag: undefined }),
      info('org/embedding', { gguf: { architecture: 'bert' } }),
      info('org/speech', { gguf: { architecture: 'kokoro' } }),
      info('org/draft', { gguf: { architecture: 'dflash' }, siblings: [{ rfilename: 'dflash-M-Q8_0.gguf' }] }),
    ]
    const found = async (engineVersion?: string) =>
      (await catalog({ '/api/models': page }).search({}, { ...ctx(16), engineVersion })).entries.map((entry) => entry.repo)
    expect(await found('b99999')).toEqual(['org/chat', 'org/new-chat'])
    expect(await found('b13663')).toEqual(['org/chat'])
    expect(await found()).toEqual(['org/chat'])
  })

  it('takes a pasted address, and encodes the text', async () => {
    const hub = catalog({ '/api/models': [] })
    await hub.search({ query: 'https://huggingface.co/org/M-GGUF/tree/main', sort: 'downloads' }, ctx(16))
    await hub.search({ query: 'a&limit=9' }, ctx(16))
    const [first, second] = hub.urls.map((url) => new URL(url).searchParams)
    expect([first.get('search'), first.get('sort')]).toEqual(['org/M-GGUF', 'downloads'])
    expect([second.get('search'), second.get('limit')]).toEqual(['a&limit=9', '50'])
  })
})

describe('catalog.tested', () => {
  const [first, second] = TESTED_MODELS
  const answersFor = (repo: string, quant: string, gib: number): Record<string, unknown> => ({
    [`/api/models/${repo}`]: info(repo), [`/api/models/${repo}/tree/main`]: [file(`M-${quant}.gguf`, gib)],
  })

  it('puts the largest that fits first and leaves out a missing repository', async () => {
    const hub = catalog({ ...answersFor(first.repo, first.quants[0], 2), ...answersFor(second.repo, second.quants[0], 5) })
    const { entries } = await hub.tested(ctx(16))
    expect(entries.map((entry) => entry.recommendedModel)).toEqual([`${second.repo}:${second.quants[0]}`, `${first.repo}:${first.quants[0]}`])
    expect(entries.every((entry) => entry.tested && entry.description)).toBe(true)
    expect(entries[0]).not.toHaveProperty('files')
  })

  it('gives the reason when no repository can be read', async () => {
    await expect(catalog({}).tested(ctx(16))).rejects.toMatchObject({ code: 'model_not_found' })
  })
})

describe('catalog.facts', () => {
  let folder: string
  beforeAll(async () => { folder = await mkdtemp(join(tmpdir(), 'adf-catalog-')) })
  afterAll(() => rm(folder, { recursive: true, force: true }))

  it('reads a file on disk with its other shards', async () => {
    const shard = (n: number): string => join(folder, `M-Q4_0-0000${n}-of-00002.gguf`)
    await writeFile(shard(1), gguf(LLAMA_KEYS))
    await writeFile(shard(2), gguf({}, { tensors: [{ name: 'a', dimensions: [10, 10], type: 0 }] }))
    expect(await catalog({}).facts(shard(1))).toMatchObject({ architecture: 'llama', parameterCount: 100 })
  })

  it('says when a file is missing or broken', async () => {
    const broken = join(folder, 'broken.gguf')
    await writeFile(broken, 'not a model')
    for (const path of [broken, join(folder, 'missing.gguf')]) {
      await expect(catalog({}).facts(path)).rejects.toMatchObject({ code: 'model_not_found' })
    }
  })
})
