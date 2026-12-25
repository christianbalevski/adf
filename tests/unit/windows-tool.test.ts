import { describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { buildDaemonEnv } from '../../src/main/backend/daemon-process'
import { skipCurrentFolderLookup, windowsTool } from '../../src/main/utils/windows-tool'

const KEY = 'NoDefaultCurrentDirectoryInExePath'
const daemonEnv = (base: NodeJS.ProcessEnv) => buildDaemonEnv(base, { settingsPath: 's', pidFile: 'p', port: 1 })

describe('windowsTool', () => {
  it('is a full path in the Windows folder', () => {
    expect(windowsTool('icacls')).toMatch(/^[a-z]:\\.*\\System32\\icacls\.exe$/i)
    expect(windowsTool('powershell')).toMatch(/\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i)
  })

  it.runIf(process.platform === 'win32')('every tool in use exists there', () => {
    for (const name of ['icacls', 'taskkill', 'tasklist', 'route', 'arp', 'reg', 'rundll32', 'clip', 'powershell']) expect(existsSync(windowsTool(name)), name).toBe(true)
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
