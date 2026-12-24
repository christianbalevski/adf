import { describe, expect, it } from 'vitest'
import { openRuntime, readRuntimeState, type RuntimeState } from '../../src/main/tui/views/runtime/state'
import type { TuiActions } from '../../src/main/tui/state/store'
import type { TuiState } from '../../src/main/tui/state/types'

describe('the Compute tab’s command output', () => {
  it('shows after a command and is gone once any tab is opened again', () => {
    const state = { viewState: {} } as TuiState
    const actions = {
      setView: () => {},
      setViewState: (view: string, value: unknown) => { state.viewState = { ...state.viewState, [view]: value } },
    } as unknown as TuiActions
    const open = (patch: Partial<Omit<RuntimeState, 'events'>>) => { openRuntime(actions, state, patch); return readRuntimeState(state) }

    expect(open({ tab: 'compute', computeOutput: 'adf-mcp  running' }).computeOutput).toBe('adf-mcp  running')
    expect(readRuntimeState(state).computeOutput).toBe('adf-mcp  running')
    expect(open({ tab: 'compute' }).computeOutput).toBeUndefined()

    open({ tab: 'compute', computeOutput: 'old' })
    open({ tab: 'status' })
    expect(open({ tab: 'compute' }).computeOutput).toBeUndefined()
  })
})
