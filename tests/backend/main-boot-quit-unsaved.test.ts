/**
 * Quitting while an agent window has unsaved text: src/main/index.ts in daemon
 * mode, Electron and the services stubbed. The main window stays open, and
 * quits made while the question is open belong to it.
 */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'

vi.mock('electron', async () => (await import('./main-boot-harness')).h.electron)
vi.mock('../../src/main/backend/orbital-cache', () => ({ registerOrbitalCacheHandlers: () => {} }))
vi.mock('../../src/main/backend/edit-recovery', () => ({ registerEditRecoveryHandlers: () => {} }))
vi.mock('../../src/main/utils/main-log-file', () => ({ installMainLogFile: () => null }))
vi.mock('../../src/main/utils/stall-monitor', () => ({ startStallMonitor: () => null, stopStallMonitor: () => {} }))
vi.mock('../../src/main/utils/scratch-dir', () => ({ purgeStaleProcessDirs: () => {} }))
vi.mock('../../src/main/services/app-updater.service', async () => {
  const { h } = await import('./main-boot-harness')
  return { initAppUpdater: () => { h.calls.push('initAppUpdater') } }
})
vi.mock('../../src/main/services/spellcheck-dictionaries.service', () => ({ initSpellcheckDictionaries: () => {} }))
// A daemon that never answers: the handoff does not depend on it.
vi.mock('../../src/main/backend/daemon-mode/connectors', () => ({
  localDaemonConnector: () => Object.assign(() => new Promise(() => {}), { logFile: null }),
  remoteDaemonConnector: () => Object.assign(() => new Promise(() => {}), { logFile: null }),
}))

import { bootMain, h, invokeMain } from './main-boot-harness'
import { IPC } from '../../src/shared/constants/ipc-channels'

type FakeWindow = InstanceType<typeof h.electron.BrowserWindow>

h.state.userData = mkdtempSync(join(tmpdir(), 'adf-main-boot-'))
process.env.ADF_USER_DATA_DIR = h.state.userData
delete process.env.ADF_INSTANCE
writeFileSync(join(h.state.userData, 'studio-backend.json'), JSON.stringify({ v: 1, mode: 'local' }))
let restore = () => {}
beforeAll(async () => { restore = await bootMain() })
afterAll(() => restore())

const QUESTION = 'dialog.showMessageBox(window: Discard your unsaved changes?)'
const asked = () => h.calls.filter((c) => c === QUESTION).length
const settle = () => new Promise((r) => setTimeout(r, 30))
/** True: the main window closes. */
const closeMain = () => {
  const preventDefault = vi.fn()
  for (const fn of (h.state.windows[0] as FakeWindow).onClose) fn({ preventDefault })
  return preventDefault.mock.calls.length === 0
}

beforeAll(async () => {
  await invokeMain(IPC.WINDOW_OPEN_AGENT, { filePath: join(h.state.userData, 'a.adf'), name: 'a' })
  expect(h.state.windows).toHaveLength(2)
  ;(h.state.windows[1] as FakeWindow).webContents.executeJavaScript = async () => false
})
beforeEach(() => { h.calls.splice(0); h.state.dialogResponses.splice(0, Infinity, 1) })

it('three quick quits ask once, and Cancel ends them all', async () => {
  for (let i = 0; i < 3; i++) for (const fn of h.state.appHandlers.get('before-quit')!) fn({ preventDefault: () => {} })
  await settle()
  expect(asked()).toBe(1)
  expect(h.calls).not.toContain('app.exit')
})

it.skipIf(process.platform === 'darwin')('Cancel keeps the main window open too (Windows, Linux)', async () => {
  const close = vi.spyOn(h.state.windows[0] as FakeWindow, 'close')
  expect(closeMain()).toBe(false)
  await settle()
  expect(asked()).toBe(1)
  expect(close).not.toHaveBeenCalled()
  // Asked again the next time, and closed on OK.
  h.state.dialogResponses.push(0)
  expect(closeMain()).toBe(false)
  await settle()
  expect(asked()).toBe(2)
})
