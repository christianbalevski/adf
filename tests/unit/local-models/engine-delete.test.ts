import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { deleteCachedModel } from '../../../src/main/local-models/delete-cached'

const COMMIT = 'a'.repeat(40)
let dir: string
let models: string
let repo: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'adf-delete-'))
  models = join(dir, 'models')
  repo = join(models, 'models--box--m-GGUF')
  mkdirSync(join(repo, 'blobs'), { recursive: true })
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** Windows makes links in Developer Mode only; the engine copies the files there then. */
const links = ((): boolean => {
  const probe = mkdtempSync(join(tmpdir(), 'adf-link-'))
  try {
    symlinkSync('x', join(probe, 'link'))
    return true
  } catch {
    return false
  } finally {
    rmSync(probe, { recursive: true, force: true })
  }
})()

/** A file of the snapshot: a link to `blob`, or a file of its own. */
function file(name: string, blob?: string, commit = COMMIT): string {
  const path = join(repo, 'snapshots', commit, name)
  mkdirSync(dirname(path), { recursive: true })
  if (!blob) writeFileSync(path, name)
  else {
    if (!existsSync(join(repo, 'blobs', blob))) writeFileSync(join(repo, 'blobs', blob), blob)
    symlinkSync(join('..', '..', 'blobs', blob), path)
  }
  return path
}
const snapshot = () => readdirSync(join(repo, 'snapshots', COMMIT)).sort()
const blobs = () => readdirSync(join(repo, 'blobs')).sort()

describe('deleting a model without the engine', () => {
  it('removes its files, and the repository with the last one', async () => {
    for (const name of ['m-Q8_0-00001-of-00002.gguf', 'm-Q8_0-00002-of-00002.gguf', 'm-Q4_K_M.gguf', 'mmproj-m-Q8_0.gguf']) file(name)
    await deleteCachedModel(models, 'box/m-GGUF:Q8_0')
    // The projector serves the other quant.
    expect(snapshot()).toEqual(['m-Q4_K_M.gguf', 'mmproj-m-Q8_0.gguf'])
    await deleteCachedModel(models, 'box/m-GGUF:Q4_K_M')
    expect(readdirSync(models)).toEqual([])
  })

  it.runIf(links)('keeps a blob that another quant or revision names', async () => {
    file('m-Q8_0.gguf', 'one')
    file('m-Q8_0-00001-of-00002.gguf', 'both')
    file('m-Q4_K_M.gguf', 'both')
    file('readme.md', 'text', 'b'.repeat(40))
    await deleteCachedModel(models, 'box/m-GGUF:Q8_0')
    expect(snapshot()).toEqual(['m-Q4_K_M.gguf'])
    expect(blobs()).toEqual(['both', 'text'])
  })

  it.runIf(links)('touches nothing outside the models folder', async () => {
    const outside = join(dir, 'mine.gguf')
    writeFileSync(outside, 'mine')
    mkdirSync(join(repo, 'snapshots', COMMIT), { recursive: true })
    symlinkSync(outside, join(repo, 'snapshots', COMMIT, 'm-Q8_0.gguf'))
    writeFileSync(join(models, 'unfinished-downloads.json'), JSON.stringify({ downloads: [{ model: 'box/m-GGUF:Q8_0', partials: [{ path: outside }] }] }))
    await deleteCachedModel(models, 'box/m-GGUF:Q8_0')
    expect(readFileSync(outside, 'utf-8')).toBe('mine')
    expect(existsSync(repo)).toBe(false)

    mkdirSync(join(dir, 'elsewhere', 'snapshots', COMMIT), { recursive: true })
    writeFileSync(join(dir, 'elsewhere', 'snapshots', COMMIT, 'm-Q8_0.gguf'), 'x')
    symlinkSync(join(dir, 'elsewhere'), repo, 'junction')
    await expect(deleteCachedModel(models, 'box/m-GGUF:Q8_0')).rejects.toMatchObject({ code: 'not_deletable' })
    await deleteCachedModel(models, '..\\..\\elsewhere:Q8_0').catch(() => {})
    expect(existsSync(join(dir, 'elsewhere', 'snapshots', COMMIT, 'm-Q8_0.gguf'))).toBe(true)
  })

  it('removes the parts of a paused download that no other one needs', async () => {
    const part = (name: string) => join(repo, 'blobs', name)
    for (const name of ['a.downloadInProgress', 'done', 'shared.downloadInProgress']) writeFileSync(part(name), name)
    const list = join(models, 'unfinished-downloads.json')
    const paths = (...names: string[]) => names.map((name) => ({ kind: '', path: part(name) }))
    const other = { model: 'box/m-GGUF:Q4_K_M', sidecars: [], partials: paths('shared.downloadInProgress') }
    writeFileSync(list, JSON.stringify({ downloads: [{ model: 'box/m-GGUF:Q8_0', sidecars: [], partials: paths('a.downloadInProgress', 'done.downloadInProgress', 'shared.downloadInProgress') }, other] }))
    await deleteCachedModel(models, 'box/m-GGUF:Q8_0')
    expect(blobs()).toEqual(['shared.downloadInProgress'])
    expect(JSON.parse(readFileSync(list, 'utf-8'))).toEqual({ downloads: [other] })
  })
})
