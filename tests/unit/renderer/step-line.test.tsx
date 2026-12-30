import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { StepLine } from '../../../src/renderer/components/agent/StepLine'
import type { LoopStep } from '../../../src/renderer/utils/loop-activity'
import { mount, settle } from './support/host-render'
import { stubPanelWindow } from './support/panel-window'

// Only the text is under test.
vi.mock('../../../src/renderer/components/orbital', () => ({ OrbitalAvatar: () => null, useOpenAgentOrbitalSeed: () => null }))
;(globalThis as { React?: typeof React }).React = React

let ui: ReturnType<typeof mount> | undefined
afterEach(() => {
  ui?.unmount()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('names each step and counts its seconds from its start', async () => {
  vi.useFakeTimers({ now: 100_000, toFake: ['Date', 'setInterval', 'clearInterval'] })
  stubPanelWindow({})
  const show = (step: LoopStep) => <StepLine step={step} model={{ provider: 'p1', model_id: 'm' }} />
  ui = mount(show({ kind: 'compacting', since: 58_000 }))
  await settle()
  expect(ui.errors).toEqual([])
  expect(ui.text()).toBe('Compacting… · 0:42')
  vi.advanceTimersByTime(3000)
  await settle()
  expect(ui.text()).toBe('Compacting… · 0:45')

  ui.rerender(show({ kind: 'call', tool: 'fs_write', input: { path: 'docs/fox.md' }, since: Date.now() }))
  await settle()
  expect(ui.text()).toBe('Writing fox.md…')
  ui.rerender(show({ kind: 'tool', tool: 'fs_read', input: { path: 'docs/fox.md' }, since: Date.now() + 5000 }))
  await settle()
  expect(ui.text()).toBe('Reading fox.md…')
})
