/**
 * The first launch finds an older ADF daemon on the port (a 0.7.x `adf` from
 * npm: no GET /version). Studio asks before anything moves; Quit Studio
 * leaves every file as it was, with no window and no daemon mode.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, it, vi } from 'vitest'

vi.mock('electron', async () => (await import('./main-boot-harness')).h.electron)
vi.mock('../../src/main/backend/daemon-process', async (importOriginal) => {
  // The first-launch probe of the daemon port: never the real 127.0.0.1:7385.
  const actual = await importOriginal<typeof import('../../src/main/backend/daemon-process')>()
  class Controller extends actual.DaemonProcessController {
    async detect() {
      return { state: 'unidentified' as const, status: 404, message: 'A daemon is running on port 7385 but has no GET /version; it is an older ADF build.' }
    }
  }
  return { ...actual, DaemonProcessController: Controller }
})
vi.mock('../../src/main/backend/orbital-cache', () => ({ registerOrbitalCacheHandlers: () => {} }))
vi.mock('../../src/main/backend/edit-recovery', () => ({ registerEditRecoveryHandlers: () => {} }))
vi.mock('../../src/main/utils/main-log-file', () => ({ installMainLogFile: () => null, flushMainLogSync: () => {} }))
vi.mock('../../src/main/utils/stall-monitor', () => ({ startStallMonitor: () => null, stopStallMonitor: () => {} }))
vi.mock('../../src/main/utils/scratch-dir', () => ({ purgeStaleProcessDirs: () => {} }))
vi.mock('../../src/main/services/app-updater.service', async () => {
  const { h } = await import('./main-boot-harness')
  return { initAppUpdater: () => { h.calls.push('initAppUpdater') } }
})
vi.mock('../../src/main/services/spellcheck-dictionaries.service', () => ({ initSpellcheckDictionaries: () => {} }))

import { bootMain, h } from './main-boot-harness'

h.state.userData = mkdtempSync(join(tmpdir(), 'adf-main-boot-'))
process.env.ADF_USER_DATA_DIR = h.state.userData
process.env.ADF_KEYCHAIN = '0'
delete process.env.ADF_INSTANCE
const SETTINGS = JSON.stringify({ theme: 'dark', trackedDirectories: ['C:/agents'] })
writeFileSync(join(h.state.userData, 'adf-settings.json'), SETTINGS)
let restore = () => {}
afterAll(() => restore())

it('an older daemon on the port, answered Quit Studio: nothing moved or saved, no main window', async () => {
  h.state.dialogResponses.push(2)
  restore = await bootMain('app.quit')
  expect(h.calls.filter((c) => c.startsWith('dialog.'))).toEqual([
    expect.stringMatching(/^dialog\.showMessageBox\((?:window|no parent): An ADF daemon that Studio cannot identify is running on port 7385/),
  ])
  await new Promise((r) => setTimeout(r, 50))
  for (const name of ['studio-backend.json', 'studio-handover.json', 'studio-client-settings.json']) expect(existsSync(join(h.state.userData, name)), name).toBe(false)
  expect(readFileSync(join(h.state.userData, 'adf-settings.json'), 'utf-8')).toBe(SETTINGS)
  expect(h.calls).not.toContain('initAppUpdater')
  expect(h.calls).not.toContain('ipcMain.handle(adf:backend:settings-get)')
})
