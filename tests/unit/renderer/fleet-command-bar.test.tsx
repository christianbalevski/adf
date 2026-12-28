import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { FleetCommandBar } from '../../../src/renderer/components/mesh/FleetCommandBar'
import { useFleetStore } from '../../../src/renderer/stores/fleet.store'
import { mount, type Mounted } from './support/host-render'
import { stubPanelWindow } from './support/panel-window'

;(globalThis as { React?: typeof React }).React = React

let bar: Mounted
afterEach(() => {
  bar?.unmount()
  useFleetStore.setState({ selection: [], composerOpen: false })
  vi.unstubAllGlobals()
})

it('moves emphasis from Open to Message without moving the commands or obscuring Off', async () => {
  stubPanelWindow({})
  useFleetStore.setState({ selection: ['a.adf'] })
  bar = mount(<FleetCommandBar onDone={() => {}} onOpenAgent={() => {}} onFlyTo={() => {}} />)
  const buttons = () => bar.find((n) => n.type === 'button')
  const labels = () => buttons().map((b) => b.children[0]?.text)
  const accents = () => buttons().filter((b) => String(b.props.className).includes('bg-[var(--adf-ui-accent)]')).map((b) => b.children[0]?.text)
  await vi.waitFor(() => expect(accents()).toEqual(['Open']))
  const order = labels()
  expect(order).toContain('Off')
  useFleetStore.setState({ selection: ['a.adf', 'b.adf'] })
  await vi.waitFor(() => expect(accents()).toEqual(['Message']))
  expect(labels()).toEqual(order)
  expect(buttons().find((b) => b.children[0]?.text === 'Open')?.props.disabled).toBe(true)
  expect(buttons().find((b) => b.children[0]?.text === 'Off')?.props.className).toContain('--adf-ui-danger')
  useFleetStore.setState({ composerOpen: true })
  await vi.waitFor(() => expect(accents()).toEqual(['Send']))
  expect(bar.errors).toEqual([])
})
