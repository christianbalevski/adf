import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { rotateLogFile } from '../../../src/main/utils/log-rotation'

const MB = 1024 * 1024
let dir: string

afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('rotateLogFile', () => {
  it('leaves a log under 5 MB, and a missing one, alone', () => {
    dir = mkdtempSync(join(tmpdir(), 'adf-log-rotation-'))
    const log = join(dir, 'adf-daemon.log')
    rotateLogFile(log)
    expect(existsSync(log)).toBe(false)
    writeFileSync(log, 'x'.repeat(MB))
    rotateLogFile(log)
    expect(existsSync(`${log}.1`)).toBe(false)
  })

  it('moves a full log to .1, .1 to .2, and drops the oldest', () => {
    dir = mkdtempSync(join(tmpdir(), 'adf-log-rotation-'))
    const log = join(dir, 'adf-daemon.log')
    writeFileSync(`${log}.2`, 'oldest')
    writeFileSync(`${log}.1`, 'older')
    writeFileSync(log, 'c'.repeat(5 * MB))
    rotateLogFile(log)
    expect(existsSync(log)).toBe(false)
    expect(readFileSync(`${log}.1`, 'utf8')).toHaveLength(5 * MB)
    expect(readFileSync(`${log}.2`, 'utf8')).toBe('older')
    expect(existsSync(`${log}.3`)).toBe(false)
  })
})
