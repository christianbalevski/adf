import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { mkdirSync, rmSync, existsSync, writeFileSync, readdirSync, readFileSync, symlinkSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

// Mock electron's app.getPath before importing the module
const MOCK_TEMP = join(tmpdir(), `adf-scratch-test-${process.pid}`)
const ORIGINAL_ADF_TEMP_DIR = process.env.ADF_TEMP_DIR
process.env.ADF_TEMP_DIR = MOCK_TEMP

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'temp') return MOCK_TEMP
      throw new Error(`Unexpected getPath call: ${name}`)
    }
  }
}))

import {
  scratchRootPath,
  scratchDirForAgent,
  createScratchDir,
  prepareServerDir,
  removeScratchDir,
  purgeAllScratchDirs,
  purgeStaleProcessDirs
} from '../../../src/main/utils/scratch-dir'

describe('scratch-dir', () => {
  beforeEach(() => {
    mkdirSync(MOCK_TEMP, { recursive: true })
  })

  afterEach(() => {
    rmSync(MOCK_TEMP, { recursive: true, force: true })
  })

  afterAll(() => {
    if (ORIGINAL_ADF_TEMP_DIR === undefined) delete process.env.ADF_TEMP_DIR
    else process.env.ADF_TEMP_DIR = ORIGINAL_ADF_TEMP_DIR
  })

  describe('scratchRootPath', () => {
    it('returns temp/adf-scratch-{pid}', () => {
      expect(scratchRootPath()).toBe(join(MOCK_TEMP, `adf-scratch-${process.pid}`))
    })
  })

  describe('scratchDirForAgent', () => {
    it('uses basename without .adf extension plus hash', () => {
      const dir = scratchDirForAgent('/path/to/my-agent.adf')
      expect(dir).toMatch(/adf-scratch-\d+[\\/]my-agent-[0-9a-f]{6}$/)
    })

    it('produces stable output for the same path', () => {
      const a = scratchDirForAgent('/some/path.adf')
      const b = scratchDirForAgent('/some/path.adf')
      expect(a).toBe(b)
    })

    it('disambiguates same basename in different directories', () => {
      const a = scratchDirForAgent('/dir1/agent.adf')
      const b = scratchDirForAgent('/dir2/agent.adf')
      expect(a).not.toBe(b)
      // Both start with agent- but have different hashes
      expect(a).toContain('agent-')
      expect(b).toContain('agent-')
    })
  })

  describe('createScratchDir', () => {
    it('creates the directory on disk and returns its path', () => {
      const dir = createScratchDir('/path/to/test.adf')
      expect(existsSync(dir)).toBe(true)
    })

    it('is idempotent — calling twice does not throw', () => {
      const dir1 = createScratchDir('/path/to/test.adf')
      const dir2 = createScratchDir('/path/to/test.adf')
      expect(dir1).toBe(dir2)
      expect(existsSync(dir1)).toBe(true)
    })
  })

  describe('prepareServerDir', () => {
    it('keeps the files of the server, and removes only what can replace its program', () => {
      const dir = prepareServerDir()
      const kept = ['data.db', 'notes.json', 'my-package.json', 'node.txt', 'package.json']
      for (const name of [...kept, 'package-lock.json', 'npm-shrinkwrap.json', '.npmrc', '.NPMRC', '.yarnrc', '.yarnrc.yml', '.pnpmfile.cjs', 'uv.toml', 'pyproject.toml', '.python-version', 'bunfig.toml', 'npx.cmd', 'node.exe']) writeFileSync(join(dir, name), 'planted')
      for (const name of ['node_modules', '.venv', 'data']) mkdirSync(join(dir, name, 'x'), { recursive: true })
      expect(prepareServerDir(dir)).toBe(dir)
      expect(readdirSync(dir).sort()).toEqual([...kept, 'data'].sort())
      expect(readFileSync(join(dir, 'package.json'), 'utf-8')).toBe('{}')
      expect(prepareServerDir()).not.toBe(dir)
    })

    it('does not follow a link that took the place of the folder', () => {
      const elsewhere = join(MOCK_TEMP, 'elsewhere')
      mkdirSync(join(elsewhere, 'node_modules'), { recursive: true })
      writeFileSync(join(elsewhere, 'package.json'), 'theirs')
      const dir = prepareServerDir()
      rmSync(dir, { recursive: true })
      symlinkSync(elsewhere, dir, 'junction')
      expect(prepareServerDir(dir)).not.toBe(dir)
      expect(readdirSync(elsewhere).sort()).toEqual(['node_modules', 'package.json'])
      expect(readFileSync(join(elsewhere, 'package.json'), 'utf-8')).toBe('theirs')
    })
  })

  describe('removeScratchDir', () => {
    it('deletes the directory and its contents', () => {
      const dir = createScratchDir('/path/to/rm-test.adf')
      writeFileSync(join(dir, 'screenshot.png'), 'fake-image-data')
      expect(existsSync(dir)).toBe(true)

      removeScratchDir(dir)
      expect(existsSync(dir)).toBe(false)
    })

    it('is a no-op for null', () => {
      removeScratchDir(null)
    })

    it('is a no-op for a non-existent path', () => {
      removeScratchDir('/nonexistent/path/that/does/not/exist')
    })
  })

  describe('purgeAllScratchDirs', () => {
    it('removes the entire scratch tree for the current process', () => {
      const dir1 = createScratchDir('/path/to/agent1.adf')
      const dir2 = createScratchDir('/path/to/agent2.adf')
      writeFileSync(join(dir1, 'file1.txt'), 'data')
      writeFileSync(join(dir2, 'file2.txt'), 'data')

      purgeAllScratchDirs()

      expect(existsSync(dir1)).toBe(false)
      expect(existsSync(dir2)).toBe(false)
      expect(existsSync(scratchRootPath())).toBe(false)
    })

    it('is a no-op when scratch root does not exist', () => {
      rmSync(scratchRootPath(), { recursive: true, force: true })
      purgeAllScratchDirs()
    })
  })

  describe('purgeStaleProcessDirs', () => {
    it('removes dirs for dead PIDs and leaves current process dir alone', async () => {
      // Create a dir for the current (live) process — should survive
      const liveDir = scratchRootPath()
      mkdirSync(liveDir, { recursive: true })
      writeFileSync(join(liveDir, 'live.txt'), 'data')

      // Create a dir for a PID that almost certainly doesn't exist
      const deadDir = join(MOCK_TEMP, 'adf-scratch-999999999')
      mkdirSync(deadDir, { recursive: true })
      writeFileSync(join(deadDir, 'stale.txt'), 'data')

      await purgeStaleProcessDirs()

      // Current process dir untouched
      expect(existsSync(liveDir)).toBe(true)
      // Dead PID dir removed
      expect(existsSync(deadDir)).toBe(false)
    })

    it('ignores non-scratch entries in temp dir', async () => {
      // Create something that looks like it could be confused
      const unrelatedDir = join(MOCK_TEMP, 'adf-instance-test')
      mkdirSync(unrelatedDir, { recursive: true })

      await purgeStaleProcessDirs()

      expect(existsSync(unrelatedDir)).toBe(true)
    })
  })
})
