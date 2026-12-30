import { describe, expect, it } from 'vitest'
import { cacheRamMib } from '../../../src/shared/local-models/fit'
import { buildPreset, checkModelOptions } from '../../../src/main/local-models/model-options'
import { ADVANCED_OPTIONS, COMMON_OPTIONS } from '../../../src/shared/local-models/advanced-options'
import type { LocalModelOptions } from '../../../src/shared/types/local-models.types'

const settings = { parallel: 2, idleMinutes: 30, ramBytes: 64 * 1024 ** 3 }
const ID = 'box/model-GGUF:Q4_K_M'
const section = (model: Partial<Parameters<typeof buildPreset>[1][0]>, own = settings): string =>
  buildPreset(own, [{ id: ID, options: {}, context: 32768, ...model }]).text.split(`[${ID}]\n`)[1]
const advanced = (key: string, value: string) => () => checkModelOptions({ advanced: [{ key, value }] })

describe('preset', () => {
  it('writes the automatic values', () => {
    const { text } = buildPreset({ ...settings, device: 'none' }, [{ id: ID, options: {}, context: 32768 }])
    expect(text).toContain('[*]\noffline = true\nparallel = 2\ncache-ram = 4096\ndevice = none\n')
    // The engine divides its context between the parallel requests.
    expect(text).toContain(`[${ID}]\nctx-size = 65536\nsleep-idle-seconds = 1800\n`)
    expect(cacheRamMib(8 * 1024 ** 3)).toBe(512)
    expect(cacheRamMib(512 * 1024 ** 3)).toBe(8192)
  })

  it('writes the owner\'s options', () => {
    const text = section({ options: checkModelOptions({ context: 8192, kvCache: 'q8_0', gpuLayers: 0, vision: false, keepLoaded: true, advanced: [{ key: '--top-k', value: '20' }] }), context: 8192 })
    expect(text).toBe('ctx-size = 16384\ncache-type-k = q8_0\ncache-type-v = q8_0\nn-gpu-layers = 0\nmmproj-auto = false\nsleep-idle-seconds = -1\ntop-k = 20\n')
  })

  it('uses a draft head on disk unless speculative is off', () => {
    expect(section({ draft: { kind: 'mtp' } })).toContain('spec-type = draft-mtp\n')
    expect(section({ draft: { kind: 'mtp' }, options: { speculative: false } })).not.toContain('spec-')
    expect(section({ draft: { kind: 'mtp' }, options: { advanced: [{ key: 'spec-type', value: 'draft-mtp,ngram-mod' }] } })).toContain('spec-type = draft-mtp,ngram-mod\n')
    const files = { model: '/Users/me/models/a.gguf', mmproj: '/Users/me/models/mmproj-a.gguf' }
    expect(section({ files, draft: { kind: 'eagle3', path: '/Users/me/models/eagle3-a.gguf' } })).toBe(
      'model = /Users/me/models/a.gguf\nctx-size = 65536\nmmproj = /Users/me/models/mmproj-a.gguf\nsleep-idle-seconds = 1800\nspec-draft-model = /Users/me/models/eagle3-a.gguf\nspec-type = draft-eagle3\n')
  })
})

describe('a draft head inside the model', () => {
  const own = (options: LocalModelOptions) => section({ draftHead: true, options })
  const typed = (value: string) => ({ advanced: [{ key: 'spec-type', value }] })

  it('is used when Speculative is on', () => {
    expect(own({})).not.toContain('spec-')
    expect(own({ speculative: true })).toContain('spec-type = draft-mtp\n')
    expect(own({ speculative: true, ...typed('ngram-mod') })).toContain('spec-type = draft-mtp,ngram-mod\n')
    expect(section({ options: { speculative: true } })).not.toContain('spec-')
  })

  it('follows a spec-type of the owner, until Speculative is off', () => {
    expect(own(typed('draft-mtp'))).toContain('spec-type = draft-mtp\n')
    expect(own({ speculative: false, ...typed('draft-mtp') })).not.toContain('spec-')
    expect(own({ speculative: false, ...typed('draft-mtp,ngram-mod') })).toContain('spec-type = ngram-mod\n')
  })
})

describe('model options', () => {
  it.each(['a\nhost = 0.0.0.0', 'a;b', 'a#b', '[*]', 'a\rb', ''])('refuses the value %j', (value) => {
    expect(advanced('reasoning-budget-message', value)).toThrow(/cannot be used/)
  })

  it.each([
    'host', 'port', 'api-key', 'api-key-file', 'ssl-key-file', 'cors-origins', 'model', 'm', 'model-url', 'mu', 'hf-repo', 'hf', 'hf-token', 'docker-repo',
    'models-dir', 'models-preset', 'lora', 'control-vector', 'grammar-file', 'json-schema-file', 'chat-template-file', 'mmproj', 'mmproj-url', 'spec-draft-model', 'md',
    'tools', 'agent', 'webui', 'ui', 'ui-mcp-proxy', 'log-file', 'slot-save-path', 'media-path', 'path', 'rpc', 'LLAMA_ARG_HOST', 'llama_api_key', 'constructor', '__proto__', 'x]\n[y',
  ])('refuses %s', (key) => {
    expect(advanced(key, '1')).toThrow(/not an option ADF accepts|is set by ADF/)
  })

  it('accepts every option the clients show', () => {
    for (const { key } of COMMON_OPTIONS) expect(advanced(key, '1')).not.toThrow()
  })

  it('names the setting of an option ADF sets', () => {
    expect(advanced('-c', '4096')).toThrow('c is set by ADF. Use the Context setting.')
    expect(Object.keys(ADVANCED_OPTIONS)).not.toContain('ctx-size')
  })

  it('checks every value', () => {
    expect(advanced('top-k', 'many')).toThrow(/not a value top-k accepts/)
    expect(advanced('top-k', '1e3')).toThrow()
    expect(advanced('chat-template-kwargs', '{"enable_thinking":false}')).not.toThrow()
    expect(advanced('spec-type', 'draft-simple')).toThrow()
    expect(() => checkModelOptions({ context: 1.5 })).toThrow(/Context/)
    expect(() => checkModelOptions({ kvCache: 'q2' })).toThrow(/KV cache/)
    expect(() => checkModelOptions({ colour: 'red' })).toThrow(/no model option/)
    expect(() => checkModelOptions({ advanced: [{ key: 'seed', value: '1' }, { key: 'seed', value: '2' }] })).toThrow(/more than once/)
    expect(checkModelOptions({ context: undefined, advanced: [] })).toEqual({})
  })
})
