import { expect } from 'vitest'
import { IPC } from '../../../src/shared/constants/ipc-channels'
import { agentEvents, storedChat } from '../harness/checks'
import type { LlmReply } from '../harness/mock-llm'
import { isEvent, isState, openAgent, readChat } from '../harness/renderer'
import type { Scenario } from '../harness/scenario'

/**
 * The composer's Stop (AGENT_INTERRUPT): the same runtime interrupt as the terminal app's Esc. The interrupted turn's model request
 * is held open, so the interrupt lands while the request is in flight.
 */

type InterruptEvent = { payload?: { content?: unknown; interrupted?: boolean } }

/** A gate; a fresh one per run (the scenario object is shared by every run). */
function gate(): { promise: Promise<void>; open: () => void } {
  let open = () => {}
  const promise = new Promise<void>((resolve) => { open = resolve })
  return { promise, open }
}

/** `arrived` opens when the long request reached the model. Its reply is never written: the interrupt cancels it. */
let arrived: ReturnType<typeof gate> | null = null
const never = new Promise<void>(() => {})

export const turnInterruptScenario: Scenario = {
  name: 'turn-interrupt',
  description:
    'Start agent-1 idle and send a chat whose model request stays in flight; Stop (AGENT_INTERRUPT) ends the turn: "Turn interrupted" in the loop, back to idle. A second Stop with nothing running answers interrupted false; the next chat runs as usual.',
  fixtures: [{ name: 'agent-1' }],
  quietMs: 1000,
  llm: (req): LlmReply => {
    if (req.isPreflight) return { text: 'ok' }
    if (arrived && req.last?.text.includes('Long task.')) {
      arrived.open()
      return { text: 'Never sent.', hold: never }
    }
    return { text: 'Back and ready.' }
  },
  async run(ctx) {
    arrived = gate()
    const agent = ctx.agent('agent-1')
    try {
      await openAgent(ctx, agent.filePath)
      await ctx.invoke(IPC.AGENT_START, { filePath: agent.filePath, hasUserMessage: true })
      const turn = ctx.invoke(IPC.AGENT_INVOKE, { userMessage: 'Long task.', filePath: agent.filePath })
      await ctx.waitForPush(IPC.AGENT_EVENT, 'thinking', isState('thinking'))
      await arrived.promise

      expect(await ctx.invoke(IPC.AGENT_INTERRUPT, { filePath: agent.filePath })).toMatchObject({ interrupted: true })
      await ctx.waitForPush(IPC.AGENT_EVENT, 'Turn interrupted in the loop', (p) => isEvent('context_injected')(p) && String((p as InterruptEvent).payload?.content).includes('Turn interrupted'))
      await ctx.waitForPush(IPC.AGENT_EVENT, 'interrupted turn complete', (p) => isEvent('turn_complete')(p) && (p as InterruptEvent).payload?.interrupted === true)
      await ctx.waitForPush(IPC.AGENT_EVENT, 'back to idle', isState('idle'))
      await turn

      // Nothing running now: answered, nothing changes.
      expect(await ctx.invoke(IPC.AGENT_INTERRUPT, { filePath: agent.filePath })).toMatchObject({ interrupted: false })

      await ctx.invoke(IPC.AGENT_INVOKE, { userMessage: 'Are you there?', filePath: agent.filePath })
      await ctx.waitForPush(IPC.AGENT_EVENT, 'turn complete', (p) => isEvent('turn_complete')(p) && (p as InterruptEvent).payload?.interrupted !== true)
      await ctx.waitForPush(IPC.AGENT_EVENT, 'idle again', isState('idle'))
      expect(await readChat(ctx)).toEqual([
        ['user', 'Long task.'], ['context', 'system_prompt'], ['context', 'runtime'], ['user', 'Are you there?'], ['text', 'Back and ready.'],
      ])
      await ctx.invoke(IPC.AGENT_STOP)
    } finally {
      arrived = null
    }
  },
  check(run) {
    expect(agentEvents(run)).toEqual([
      'context system_prompt', 'state thinking', 'usage estimate', 'context runtime', 'interrupted ""', 'state idle',
      'state thinking', 'usage estimate', 'text "Back and ready."', 'usage', 'turn "Back and ready."', 'state idle',
    ])
    expect(storedChat(run, 'agent-1')).toHaveLength(5)
    expect(storedChat(run, 'agent-1')[2]).toContain('Turn interrupted by user.')
  },
}

export const INTERRUPT_SCENARIOS: readonly Scenario[] = [turnInterruptScenario]
