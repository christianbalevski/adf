// daemon-token is restricted to the current user before the token is in it.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const seen = vi.hoisted(() => ({ contents: [] as string[], result: true }))
vi.mock('../src/main/utils/secret-file', () => ({
  protectSecretFile: (path: string) => { seen.contents.push(readFileSync(path, 'utf8')); return seen.result },
}))

import { ensureDaemonToken, readDaemonToken } from '../src/main/daemon/daemon-token'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'adf-daemon-token-')); seen.contents = []; seen.result = true })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('writing daemon-token', () => {
  it('mints and replaces it through a file that was empty when it was restricted', () => {
    const minted = ensureDaemonToken(dir)
    expect(minted.created).toBe(true)
    expect(seen.contents).toEqual([''])
    expect(readDaemonToken(dir)).toBe(minted.token)
    writeFileSync(minted.path, 'not a token\n')
    const replaced = ensureDaemonToken(dir)
    expect(replaced.created).toBe(true)
    expect(seen.contents).toEqual(['', ''])
    expect(readDaemonToken(dir)).toBe(replaced.token)
    expect(readdirSync(dir)).toEqual(['daemon-token'])
  })

  it('keeps a valid token, and still writes one where the file cannot be restricted', () => {
    seen.result = false
    const minted = ensureDaemonToken(dir)
    expect(existsSync(minted.path)).toBe(true)
    expect(ensureDaemonToken(dir)).toMatchObject({ created: false, token: minted.token })
  })
})
