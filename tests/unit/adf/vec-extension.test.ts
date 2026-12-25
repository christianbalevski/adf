import { readdirSync, readFileSync } from 'fs'
import { join, sep } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const loadable = vi.hoisted(() => ({ path: '' }))
vi.mock('sqlite-vec', () => ({ getLoadablePath: () => loadable.path }))

import { omitShareTables } from '../../../src/main/adf/share-tables'
import { vecExtensionPath } from '../../../src/main/adf/vec-extension'

const packaged = ['', 'opt', 'app', 'resources', 'app.asar', 'node_modules', 'sqlite-vec', 'vec0.so'].join(sep)
const unpacked = packaged.replace('app.asar', 'app.asar.unpacked')

afterEach(() => { loadable.path = '' })

describe('the sqlite-vec path', () => {
  it('points outside app.asar in a packaged app, and is unchanged elsewhere', () => {
    loadable.path = packaged
    expect(vecExtensionPath()).toBe(unpacked)
    loadable.path = unpacked
    expect(vecExtensionPath()).toBe(unpacked)
    loadable.path = ['', 'repo', 'node_modules', 'sqlite-vec', 'vec0.so'].join(sep)
    expect(vecExtensionPath()).toBe(loadable.path)
  })

  it('is what leaving a vector table out of a shared copy loads', () => {
    loadable.path = packaged
    const loaded: string[] = []
    const run = vi.fn()
    const db = {
      prepare: () => ({ all: () => [{ name: 'local_vec', sql: 'CREATE VIRTUAL TABLE local_vec USING vec0(e float[2])' }], run }),
      loadExtension: (path: string) => { loaded.push(path) },
    }
    omitShareTables(db as never, ['local_vec'])
    expect(loaded).toEqual([unpacked])
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('is the only way main loads the extension', () => {
    const root = join(__dirname, '../../../src/main')
    const direct = (readdirSync(root, { recursive: true }) as string[])
      .filter((f) => f.endsWith('.ts') && /sqliteVec\.load\(|from 'sqlite-vec'/.test(readFileSync(join(root, f), 'utf8')))
    expect(direct).toEqual([join('adf', 'vec-extension.ts')])
  })
})
