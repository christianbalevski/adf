import { describe, expect, it } from 'vitest'
import { findSidecar, repoModels, repoSidecars, type RepoFile } from '../../../src/main/local-models/catalog/repo-files'

const files = (...paths: string[]): RepoFile[] => paths.map((path, i) => ({ path, size: 100 + i }))
const quants = (...paths: string[]): string[] => repoModels(files(...paths)).map((model) => model.quant)

describe('repoModels', () => {
  it('names a model by the tag the engine lists, without the UD prefix', () => {
    expect(quants('M-Q4_K_M.gguf', 'M-UD-Q5_K_XL.gguf', 'M-BF16.gguf', 'm-q8_0.gguf')).toEqual(['Q4_K_M', 'Q5_K_XL', 'BF16', 'Q8_0'])
  })

  it('puts shards together in order, and leaves out a model with a shard missing', () => {
    const models = repoModels(files('A/M-Q8_0-00002-of-00002.gguf', 'A/M-Q8_0-00001-of-00002.gguf', 'M-Q4_0-00001-of-00003.gguf'))
    expect(models.map((model) => [model.quant, model.files.map((file) => file.path)])).toEqual([
      ['Q8_0', ['A/M-Q8_0-00001-of-00002.gguf', 'A/M-Q8_0-00002-of-00002.gguf']],
    ])
  })

  it('offers one model for a quant, the first in the list, as the engine takes it', () => {
    const models = repoModels(files('M-Q4_K_M.gguf', 'M-UD-Q4_K_M.gguf'))
    expect(models.map((model) => model.primary.path)).toEqual(['M-Q4_K_M.gguf'])
  })

  it('does not offer sidecars, draft heads and calibration data as models', () => {
    expect(quants('mmproj-M-BF16.gguf', 'mtp-M-Q8_0.gguf', 'M-DFlash2-Q8_0.gguf', 'imatrix.gguf', 'M-Q4_0.gguf', 'README.md')).toEqual(['Q4_0'])
  })

  it('offers nothing when the engine would read a preset', () => {
    expect(quants('preset.ini', 'M-Q4_0.gguf')).toEqual([])
  })
})

describe('findSidecar', () => {
  it('looks in the folder of the model and above it only', () => {
    const list = files('M-Q8_0.gguf', 'MTP/mtp-M-Q8_0.gguf', 'mmproj-BF16.gguf')
    expect(repoSidecars(list, repoModels(list))).toEqual(['mmproj'])
    const nested = files('Q8_0/M-Q8_0.gguf', 'mtp-M-Q8_0.gguf')
    expect(repoSidecars(nested, repoModels(nested))).toEqual(['mtp'])
  })

  it('takes the draft head with the quant of the model', () => {
    const list = files('M-Q8_0.gguf', 'mtp-M-BF16.gguf', 'mtp-M-Q4_0.gguf', 'mtp-M-Q8_0.gguf')
    expect(findSidecar(list, repoModels(list)[0], 'mtp')?.path).toBe('mtp-M-Q8_0.gguf')
  })
})
