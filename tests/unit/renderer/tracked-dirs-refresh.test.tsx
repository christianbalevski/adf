/**
 * The phone's agent list mounts on every open and on every edge swipe. It
 * reads the folders for each open, not for a swipe that was cancelled.
 */
import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mount } from './support/host-render'
import { stubPanelWindow } from './support/panel-window'

;(globalThis as { React?: typeof React }).React = React

const DIR = '/agents'
const files = () => [{ filePath: '/agents/agent-1.adf', fileName: 'agent-1.adf', agentName: 'agent-1' }]
const settle = () => new Promise((r) => setTimeout(r, 20))
let reads: string[]

async function load() {
  vi.resetModules()
  const { Sidebar } = await import('../../../src/renderer/components/layout/Sidebar')
  const { trackedDirsActions } = await import('../../../src/renderer/hooks/useTrackedDirs')
  const { useTrackedDirsStore } = await import('../../../src/renderer/stores/tracked-dirs.store')
  /** Open the phone's list, close it, and answer with what it read. */
  const open = async () => {
    const list = mount(<Sidebar overlay />)
    await settle()
    expect(list.errors).toEqual([])
    expect(list.text()).toContain('agent-1')
    list.unmount()
    return reads.splice(0)
  }
  return { Sidebar, open, actions: trackedDirsActions(), store: useTrackedDirsStore }
}

beforeEach(() => {
  reads = []
  stubPanelWindow({
    getTrackedDirectories: async () => { reads.push('list'); return { directories: [DIR] } },
    scanTrackedDirectory: async (dir: string) => { reads.push(dir); return { files: files() } },
    onTrackedDirsChanged: () => () => {},
  })
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('reads for an open, not for a swipe that was cancelled', async () => {
  const { Sidebar } = await load()
  const cancelled = mount(<Sidebar overlay preview />)
  await settle()
  cancelled.unmount()
  expect(reads).toEqual([])
  const list = mount(<Sidebar overlay preview />)
  list.rerender(<Sidebar overlay preview={false} />)
  await settle()
  expect(reads).toEqual(['list', DIR])
  expect(list.errors).toEqual([])
  list.unmount()
}, 30_000)

it('every open reads again: not every change of the folders is announced', async () => {
  const { open, store } = await load()
  expect(await open()).toEqual(['list', DIR])
  // Another client stopped tracking a folder, or the watcher missed a new file.
  Object.assign(window.adfApi, { scanTrackedDirectory: async (dir: string) => {
    reads.push(dir)
    return { files: [...files(), { filePath: '/agents/agent-2.adf', fileName: 'agent-2.adf', agentName: 'agent-2' }] }
  } })
  expect(await open()).toEqual(['list', DIR])
  expect(store.getState().filesByDir[DIR]).toHaveLength(2)
}, 30_000)

it('the desktop sidebar reads on every mount', async () => {
  const { Sidebar } = await load()
  for (let i = 0; i < 2; i++) { const sidebar = mount(<Sidebar />); await settle(); sidebar.unmount() }
  expect(reads).toEqual(['list', DIR, 'list', DIR])
}, 30_000)

it('a rescan that found nothing new leaves the store as it was, on every runtime', async () => {
  const { actions, store } = await load()
  await actions.loadDirectories()
  store.getState().setDirectories([DIR], 'remote:host-1')
  store.getState().setFilesForDir(DIR, files(), 'remote:host-1')
  const before = store.getState()
  const notified = vi.fn()
  store.subscribe(notified)
  await actions.loadDirectories()
  store.getState().setDirectories([DIR], 'remote:host-1')
  store.getState().setFilesForDir(DIR, files(), 'remote:host-1')
  expect(store.getState()).toBe(before)
  expect(notified).not.toHaveBeenCalled()
  store.getState().setFilesForDir(DIR, [{ ...files()[0], reviewed: true }])
  expect(store.getState().filesByDir[DIR][0].reviewed).toBe(true)
}, 30_000)
