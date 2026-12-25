import { AgentNetworks } from '../../../src/main/services/agent-network'
import { afterEach, describe, expect, it } from 'vitest'
import { AdfCallHandler } from '../../../src/main/runtime/adf-call-handler'
import { withSource } from '../../../src/main/runtime/execution-context'
import { clearAllUmbilicalBuses, ensureUmbilicalBus, type UmbilicalEvent } from '../../../src/main/runtime/umbilical-bus'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'

const AGENT_ID = 'emit-event-test'

function makeHandler() {
  return new AdfCallHandler({ networks: new AgentNetworks(),
    toolRegistry: { get: () => null } as never,
    workspace: { insertLog: () => {} } as never,
    config: {
      name: AGENT_ID,
      id: AGENT_ID,
      tools: [],
      code_execution: { emit_event: true },
    } as unknown as AgentConfig,
    provider: {} as never,
  })
}

function tapBus(): UmbilicalEvent[] {
  const events: UmbilicalEvent[] = []
  ensureUmbilicalBus(AGENT_ID).subscribe((event) => { events.push(event) })
  return events
}

describe('AdfCallHandler emit_event', () => {
  afterEach(() => clearAllUmbilicalBuses())

  it('delivers a custom event to the agent umbilical bus', async () => {
    const events = tapBus()
    const result = await withSource('agent:code', AGENT_ID, () =>
      makeHandler().handleCall('emit_event', { event_type: 'custom.build_done', payload: { ok: true, count: 3 } })
    )

    expect(result).toEqual({ result: 'Emitted custom.build_done.' })
    expect(events).toHaveLength(1)
    expect(events[0].event_type).toBe('custom.build_done')
    expect(events[0].agent_id).toBe(AGENT_ID)
    expect(events[0].payload).toEqual({ ok: true, count: 3 })
  })

  it('refuses an event_type outside the custom namespace and emits nothing', async () => {
    const events = tapBus()
    const result = await withSource('agent:code', AGENT_ID, () =>
      makeHandler().handleCall('emit_event', { event_type: 'tool.call', payload: { ok: true } })
    )

    expect(result.errorCode).toBe('INVALID_EVENT_TYPE')
    expect(events).toHaveLength(0)
  })
})
