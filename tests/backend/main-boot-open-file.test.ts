/**
 * A .adf the OS hands to Studio (a double click, macOS `open-file`):
 * src/main/index.ts in daemon mode, Electron and the services stubbed. Main
 * keeps the path until the main page asks for it, then pushes later ones. Each
 * open reaches the main page once, whatever the page is doing, and no other
 * window.
 */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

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

import { bootMain, h } from './main-boot-harness'
import { IPC } from '../../src/shared/constants/ipc-channels'

type FakeWindow = InstanceType<typeof h.electron.BrowserWindow>

h.state.userData = mkdtempSync(join(tmpdir(), 'adf-main-boot-'))
process.env.ADF_USER_DATA_DIR = h.state.userData
delete process.env.ADF_INSTANCE
writeFileSync(join(h.state.userData, 'studio-backend.json'), JSON.stringify({ v: 1, mode: 'local' }))
let restore = () => {}
beforeAll(async () => { restore = await bootMain() })
afterAll(() => restore())

it('hands each OS file open to the main page once: before its listener, live, during a reload, never another window', async () => {
  expect(h.state.windows).toHaveLength(1)
  const page = (h.state.windows[0] as FakeWindow).webContents
  const other = new h.electron.BrowserWindow().webContents
  const sentToOther = vi.spyOn(other, 'send')
  const pull = (sender = page) => h.state.handlers.get(IPC.OPEN_FILE_GET_PENDING)!({ sender })
  const open = (path: string) => {
    const preventDefault = vi.fn()
    for (const fn of h.state.appHandlers.get('open-file')!) fn({ preventDefault }, path)
    expect(preventDefault).toHaveBeenCalled()
  }
  const pushed = () => h.state.sent
    .filter((e) => e.channel === IPC.OPEN_FILE_REQUEST)
    .map((e) => (e.payload as { filePath: string }).filePath)

  // Before the page listens: kept, not pushed, and handed only to the main page.
  open('cold.adf')
  page.emit('did-finish-load')
  page.emit('did-stop-loading')
  expect(pushed()).toEqual([])
  expect(await pull(other)).toEqual({ filePath: null })
  expect(await pull()).toEqual({ filePath: 'cold.adf' })
  expect(await pull()).toEqual({ filePath: null })

  // The page listens: pushed at once, and not handed out again.
  open('live.adf')
  expect(pushed()).toEqual(['live.adf'])
  expect(await pull()).toEqual({ filePath: null })

  // The page reloads: kept for the new page, which asks once it listens.
  const loading = vi.spyOn(page, 'isLoading').mockReturnValue(true)
  open('reload.adf')
  page.emit('did-navigate')
  loading.mockReturnValue(false)
  page.emit('did-stop-loading')
  expect(pushed()).toEqual(['live.adf'])
  expect(await pull()).toEqual({ filePath: 'reload.adf' })

  // The page listens but is still loading: pushed when the load ends.
  loading.mockReturnValue(true)
  open('still-loading.adf')
  expect(pushed()).toEqual(['live.adf'])
  loading.mockRestore()
  page.emit('did-stop-loading')
  expect(pushed()).toEqual(['live.adf', 'still-loading.adf'])
  page.emit('did-stop-loading')
  expect(pushed()).toEqual(['live.adf', 'still-loading.adf'])
  expect(await pull()).toEqual({ filePath: null })

  // Not a .adf: ignored.
  open('notes.txt')
  expect(pushed()).toEqual(['live.adf', 'still-loading.adf'])
  expect(await pull()).toEqual({ filePath: null })

  expect(sentToOther).not.toHaveBeenCalled()
})
