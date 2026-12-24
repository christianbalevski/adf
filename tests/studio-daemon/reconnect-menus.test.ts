import { describe, expect, it } from 'vitest'
import { withoutReconnectMenus } from './harness/normalize'

/**
 * Rule G4 (harness/normalize.ts): CI run 39157150645 (windows,
 * template-create) dropped the client stream once, and the two extra menu
 * builds changed the recording. Any other extra build stays a difference.
 */
const menu = (status: string | null) => ({
  api: 'Menu.setApplicationMenu',
  args: [[{ role: 'help', submenu: [{ label: 'Open Daemon Log' }, ...(status ? [{ label: `ADF daemon: ${status}` }] : [])] }]],
})
const other = { api: 'other', args: [] }

describe('golden form: menu builds of a dropped stream', () => {
  it('keeps the boot pair and leaves out a reconnect\'s pair', () => {
    expect(withoutReconnectMenus([menu('connecting'), menu(null), other, menu('reconnecting'), menu(null)]))
      .toEqual([menu('connecting'), menu(null), other])
  })

  it('keeps an extra build that follows no status line', () => {
    const calls = [menu('connecting'), menu(null), menu(null)]
    expect(withoutReconnectMenus(calls)).toEqual(calls)
  })

  it('keeps a status line that never went away', () => {
    const calls = [menu('connecting'), menu(null), menu('disconnected')]
    expect(withoutReconnectMenus(calls)).toEqual(calls)
  })
})
