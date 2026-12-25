import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { listTree } from './harness/state-dump'

let root: string
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('studio-daemon harness: listTree', () => {
  it('leaves out a file that is removed while the folder is listed', () => {
    root = mkdtempSync(join(tmpdir(), 'adf-list-tree-'))
    for (const name of ['a.adf', 'a.adf-wal', 'b.adf']) writeFileSync(join(root, name), '')
    // `skip` runs between reading the folder and looking at the file.
    const tree = listTree(root, (rel) => {
      if (rel === 'a.adf-wal') rmSync(join(root, rel))
      return false
    })
    expect(tree).toEqual(['f a.adf', 'f b.adf'])
  })
})
