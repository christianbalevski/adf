import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { canonicalModelId, readUnfinishedDownloads, scanCachedModels } from '../../../src/main/local-models/cached-models'
import { findModelFolders, scanFolders } from '../../../src/main/local-models/folders'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'adf-folders-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

function file(path: string, bytes = 10): string {
  const full = join(root, path)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, Buffer.alloc(bytes))
  return full
}

describe('folder models', () => {
  it('finds models in publisher/repository folders with their projector and draft head', async () => {
    file('pub/Vision-GGUF/Vision-Q4_K_M.gguf', 100)
    const mmproj = file('pub/Vision-GGUF/mmproj-Vision-f16.gguf', 20)
    file('pub/Vision-GGUF/mmproj-Vision-Q8_0.gguf', 10)
    const draft = file('pub/Vision-GGUF/mtp-Vision-Q4_K_M.gguf', 5)
    file('pub/Vision-GGUF/config.json')
    expect(await scanFolders([root])).toEqual([{
      id: 'pub/Vision-GGUF/Vision-Q4_K_M', name: 'Vision-Q4_K_M', path: join(root, 'pub/Vision-GGUF/Vision-Q4_K_M.gguf'),
      repo: 'pub/Vision-GGUF', quant: 'Q4_K_M', sizeBytes: 100, mmproj, draft: { kind: 'mtp', path: draft }, sidecarBytes: 25,
    }])
  })

  it('leaves out the files macOS puts next to others on some drives', async () => {
    file('pub/V-GGUF/V-Q4_K_M.gguf', 100)
    file('pub/V-GGUF/._V-Q4_K_M.gguf', 4)
    const mmproj = file('pub/V-GGUF/mmproj-V-f16.gguf', 20)
    file('pub/V-GGUF/._mmproj-V-f16.gguf', 4)
    expect(await scanFolders([root])).toMatchObject([{ id: 'pub/V-GGUF/V-Q4_K_M', mmproj }])
  })

  it('reads shards as one model and says when some are missing', async () => {
    file('a/b/big-Q8_0-00001-of-00002.gguf', 5)
    file('a/b/big-Q8_0-00002-of-00002.gguf', 6)
    file('a/c/part-Q8_0-00001-of-00003.gguf', 5)
    const [big, part] = await scanFolders([root])
    expect(big).toMatchObject({ id: 'a/b/big-Q8_0', sizeBytes: 11 })
    expect(big.error).toBeUndefined()
    expect(part.error).toMatch('1 of 3 files are present')
  })

  it('reports a path the preset cannot hold, with an id that can be one', async () => {
    file('a/b [x]/one;two-Q8_0.gguf')
    const [model] = await scanFolders([root])
    expect(model.id).toBe('a/b _x_/one_two-Q8_0')
    expect(model.error).toMatch(/Rename/)
  })

  it('keeps ids apart that are equal in two folders', async () => {
    file('one/m-Q8_0.gguf')
    file('two/m-Q8_0.gguf')
    const ids = (await scanFolders([join(root, 'one'), join(root, 'two')])).map((m) => m.id)
    expect(ids).toEqual(['m-Q8_0', expect.stringMatching(/^m-Q8_0@[0-9a-f]{6}$/)])
  })

  it('does not follow a link out of the folder', async () => {
    file('outside/m-Q8_0.gguf')
    file('inside/x/own-Q8_0.gguf')
    symlinkSync(join(root, 'outside'), join(root, 'inside/link'), 'junction')
    expect((await scanFolders([join(root, 'inside')])).map((m) => m.id)).toEqual(['x/own-Q8_0'])
  })

  it('finds LM Studio\'s folders, also the one in its settings', async () => {
    file('.lmstudio/models/pub/repo/a-Q8_0.gguf')
    file('elsewhere/pub/repo/b-Q8_0.gguf')
    writeFileSync(join(root, '.lmstudio/settings.json'), JSON.stringify({ downloadsFolder: join(root, 'elsewhere') }))
    expect(await findModelFolders(root, [])).toEqual([
      { path: join(root, 'elsewhere'), app: 'LM Studio', models: 1 },
      { path: join(root, '.lmstudio/models'), app: 'LM Studio', models: 1 },
    ])
    expect(await findModelFolders(root, [join(root, 'elsewhere')])).toHaveLength(1)
  })
})

describe('downloaded models', () => {
  const commit = 'a'.repeat(40)
  const snapshot = `models--box--m-GGUF/snapshots/${commit}`

  it('lists complete models of the current commit', async () => {
    file(`${snapshot}/m-UD-Q4_K_XL.gguf`, 50)
    file(`${snapshot}/mmproj-F16.gguf`, 7)
    file(`${snapshot}/m-Q8_0-00001-of-00002.gguf`, 5)
    file(`models--box--m-GGUF/snapshots/${'b'.repeat(40)}/m-Q2_K.gguf`)
    file('models--box--m-GGUF/refs/main')
    writeFileSync(join(root, 'models--box--m-GGUF/refs/main'), commit)
    expect(await scanCachedModels(root)).toEqual([{
      id: 'box/m-GGUF:Q4_K_XL', repo: 'box/m-GGUF', quant: 'Q4_K_XL', path: join(root, snapshot, 'm-UD-Q4_K_XL.gguf'), sizeBytes: 50, sidecars: ['mmproj'], sidecarBytes: 7,
    }])
  })

  it('lists downloads that stopped, with the bytes on disk', async () => {
    const done = file('blob1', 30)
    const partial = file('blob2.downloadInProgress', 12)
    writeFileSync(join(root, 'unfinished-downloads.json'), JSON.stringify({ downloads: [{ model: 'box/m-GGUF:Q8_0', partials: [{ path: `${done}.downloadInProgress` }, { path: partial }] }] }))
    expect(await readUnfinishedDownloads(root)).toEqual([{ id: 'box/m-GGUF:Q8_0', doneBytes: 42 }])
    expect(await readUnfinishedDownloads(join(root, 'none'))).toEqual([])
  })

  it('writes ids as the engine lists them', () => {
    expect(canonicalModelId('box/m-GGUF:ud-q4_k_xl')).toBe('box/m-GGUF:Q4_K_XL')
    expect(canonicalModelId('box/m-GGUF')).toBeNull()
    expect(canonicalModelId('../m:Q8_0')).toBeNull()
    expect(canonicalModelId('box/m]\n[x:Q8_0')).toBeNull()
  })
})
