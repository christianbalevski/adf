import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildDaemonEnv } from '../../src/main/backend/daemon-process'
import { findOnPathCommand, skipCurrentFolderLookup, windowsTool } from '../../src/main/utils/windows-tool'

const KEY = 'NoDefaultCurrentDirectoryInExePath'
const daemonEnv = (base: NodeJS.ProcessEnv) => buildDaemonEnv(base, { settingsPath: 's', pidFile: 'p', port: 1 })

describe('windowsTool', () => {
  it('is a full path in the Windows folder', () => {
    expect(windowsTool('icacls')).toMatch(/^[a-z]:\\.*\\System32\\icacls\.exe$/i)
    expect(windowsTool('powershell')).toMatch(/\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i)
  })

  it.runIf(process.platform === 'win32')('every tool in use exists there', () => {
    for (const name of ['icacls', 'taskkill', 'tasklist', 'route', 'arp', 'reg', 'rundll32', 'clip', 'where', 'cmd', 'powershell']) expect(existsSync(windowsTool(name)), name).toBe(true)
  })
})

describe('findOnPathCommand', () => {
  it('uses the tool of Windows, and `which` elsewhere', () => {
    expect(findOnPathCommand('podman', 'win32')).toEqual([windowsTool('where'), ['$PATH:podman']])
    expect(findOnPathCommand('podman', 'linux')).toEqual(['which', ['podman']])
  })

  it.runIf(process.platform === 'win32')('finds a program on PATH, not one in the current folder', () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-lookup-'))
    try {
      // Only looked up, never run. A copy of a real program would be virus-scanned first, for up to 30 s.
      writeFileSync(join(dir, 'adf-probe.exe'), '')
      const find = (PATH: string) => execFileSync(...findOnPathCommand('adf-probe'), { cwd: dir, env: { ...process.env, PATH }, encoding: 'utf-8', stdio: 'pipe', windowsHide: true }).trim()
      expect(find(dir).toLowerCase()).toContain('adf-probe.exe')
      expect(() => find(tmpdir())).toThrow()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('skipCurrentFolderLookup', () => {
  it('sets the variable on Windows only, keeps the user’s own value, and leaves the daemon’s environment as it was', () => {
    const env: NodeJS.ProcessEnv = {}
    skipCurrentFolderLookup(env, 'win32')
    expect(env[KEY]).toBeTruthy()
    expect(KEY in daemonEnv(env)).toBe(false)

    const own: NodeJS.ProcessEnv = { [KEY]: '1' }
    skipCurrentFolderLookup(own, 'win32')
    expect(own[KEY]).toBe('1')
    expect(daemonEnv(own)[KEY]).toBe('1')

    const posix: NodeJS.ProcessEnv = {}
    skipCurrentFolderLookup(posix, 'linux')
    expect(posix).toEqual({})
  })
})
