import { expect } from 'vitest'
import { IPC } from '../../../src/shared/constants/ipc-channels'
import type { BackgroundAgentStatus, RendererBackgroundAgentEvent } from '../../../src/shared/types/ipc.types'
import { useMessageQueueStore, queuedLoops } from '../../../src/renderer/stores/message-queue.store'
import { deliverSettledBackgroundQueues, deliverSettledQueues, queueOwnerMessage } from '../../../src/renderer/utils/queued-delivery'
import { foldAgentStatuses } from '../../../src/renderer/utils/background-agent-statuses'
import { agentEvents, backgroundEvents, storedChat } from '../harness/checks'
import type { LlmReply, LlmRequestView } from '../harness/mock-llm'
import { chatLines, inBatch, isEvent, isState, openAgent, readChat } from '../harness/renderer'
import { waitForFinishedNotice, type Scenario, type ScenarioContext } from '../harness/scenario'

/**
 * Queued messages across an agent switch, and refused sends. The queue is
 * renderer state: the queue scenario runs the renderer's own store and
 * delivery code against the backend, on every signal the queue acts on (each
 * loop's own turn end in the background batch, the loop states a re-attach
 * answers) and the sends it makes on them.
 */

/** A gate the model's reply waits on; a fresh one per run (the scenario object is shared by every run). */
function gate(): { promise: Promise<void>; open: () => void } {
  let open = () => {}
  const promise = new Promise<void>((resolve) => { open = resolve })
  return { promise, open }
}

/** Per loop: `arrived` opens when its held request reached the model, `reply` lets the reply go. */
type Hold = { arrived: ReturnType<typeof gate>; reply: ReturnType<typeof gate> }
let holds: { main: Hold; critic: Hold } | null = null
const held = (hold: Hold, text: string): LlmReply => {
  hold.arrived.open()
  return { text, hold: hold.reply.promise }
}
const said = (req: LlmRequestView, text: string) => req.messages.some((m) => m.role === 'user' && m.text.includes(text))

/**
 * The renderer's `window.adfApi.invokeAgent` over this run's backend (the
 * preload's own argument shape), for the renderer queue code the scenario
 * runs. Every send it makes is kept, so the scenario can wait for it.
 * Undone by the returned function.
 */
function rendererBridge(ctx: ScenarioContext): { sends: Promise<unknown>[]; restore: () => void } {
  const sends: Promise<unknown>[] = []
  const g = globalThis as { window?: unknown }
  const before = g.window
  g.window = {
    adfApi: {
      platform: process.platform,
      invokeAgent: (userMessage?: string, filePath?: string, content?: unknown, loop?: string) => {
        const sent = ctx.invoke(IPC.AGENT_INVOKE, { userMessage, filePath, content, loop })
        sends.push(sent)
        return sent
      },
    },
  }
  return { sends, restore: () => { g.window = before } }
}

export const queuedAcrossSwitchScenario: Scenario = {
  name: 'queued-across-switch',
  description:
    'agent-2 is mid-turn in main and in its inner loop critic; the owner queues a message for each (the renderer queue) and switches to agent-1. Each loop\'s turn end arrives in the background batch on its own and the renderer\'s delivery sends that loop\'s queue then; the switch back re-attaches with the loop states and finds nothing left to send.',
  fixtures: [
    { name: 'agent-1' },
    { name: 'agent-2', loops: [{ name: 'critic', goal: 'Review what agent-2 writes.', enabled: true, autostart: false, tools: [] }] },
  ],
  quietMs: 1000,
  backgroundStreamsOnly: true,
  llm: (req): LlmReply => {
    if (req.isPreflight) return { text: 'ok' }
    const last = req.last?.text ?? ''
    if (holds && last.includes('Long main task.')) return held(holds.main, 'Main task done.')
    if (holds && last.includes('Long critic task.')) return held(holds.critic, 'Critic task done.')
    return { text: said(req, 'Queued for critic.') ? 'Critic got the queued note.' : 'Main got the queued note.' }
  },
  async run(ctx) {
    holds = { main: { arrived: gate(), reply: gate() }, critic: { arrived: gate(), reply: gate() } }
    const agent1 = ctx.agent('agent-1')
    const agent2 = ctx.agent('agent-2')
    useMessageQueueStore.setState({ queues: {} })
    const renderer = rendererBridge(ctx)
    /** What useBackgroundAgents does with each batch: fold the list, then deliver settled queues. */
    let agents: BackgroundAgentStatus[] = []
    const onBatch = (batch: unknown) => {
      const events = batch as RendererBackgroundAgentEvent[]
      agents = foldAgentStatuses(agents, events)
      deliverSettledBackgroundQueues(agents, events, () => false)
    }
    /** The renderer's sends made since `from`, awaited (each resolves once its turn ended). */
    const sendsSettled = (from: number) => Promise.all(renderer.sends.slice(from))
    try {
      await openAgent(ctx, agent2.filePath)
      await ctx.invoke(IPC.AGENT_START, { filePath: agent2.filePath, hasUserMessage: true })
      // Both loops mid-turn: their replies are held until the scenario lets
      // them end. Each loop's request reaches the model before the next step
      // (the critic's first-turn preflight would race main's request).
      const mainTurn = ctx.invoke(IPC.AGENT_INVOKE, { userMessage: 'Long main task.', filePath: agent2.filePath })
      await ctx.waitForPush(IPC.AGENT_EVENT, 'main thinking', isState('thinking'))
      await holds.main.arrived.promise
      const criticTurn = ctx.invoke(IPC.AGENT_INVOKE, { userMessage: 'Long critic task.', filePath: agent2.filePath, loop: 'critic' })
      await ctx.waitForPush(IPC.AGENT_EVENT, 'critic thinking', isState('thinking', 'critic'))
      await holds.critic.arrived.promise

      // The owner types into each busy loop's composer: queued, nothing sent.
      expect(queueOwnerMessage(agent2.filePath, 'main', 'active', 'active', { text: 'Queued for main.' })).toBe(true)
      expect(queueOwnerMessage(agent2.filePath, 'critic', 'active', 'active', { text: 'Queued for critic.' })).toBe(true)

      // The owner switches away: agent-2 is announced in the background with
      // both loops busy, then (next batch window) its busy inner-loop count.
      await ctx.invoke(IPC.FILE_OPEN, { filePath: agent1.filePath })
      onBatch(await ctx.waitForPush(IPC.BACKGROUND_AGENT_EVENT_BATCH, 'agent-2 listed in the background', inBatch('agent_started', agent2.filePath)))
      onBatch(await ctx.waitForPush(IPC.BACKGROUND_AGENT_EVENT_BATCH, 'agent-2 inner loop busy', inBatch('agent_loops_changed', agent2.filePath)))
      await ctx.invoke(IPC.DOC_GET_BATCH)
      for (const path of ['mind.md', 'soul.md']) await ctx.invoke(IPC.DOC_READ_INTERNAL_FILE, { path, binaryContent: false })
      // Daemon mode: the bridge re-learns every running agent here, inner loops mid-turn included (seed).
      expect(await ctx.invoke(IPC.BACKGROUND_AGENT_STATUS)).toMatchObject({ agents: [{ filePath: agent2.filePath, state: 'active', activeLoops: 1 }] })
      expect(renderer.sends, 'sent while its loop was busy').toHaveLength(0)

      // main's turn ends in the background: the renderer sends main's queue.
      holds.main.reply.open()
      const mainIdle = await ctx.waitForPush(IPC.BACKGROUND_AGENT_EVENT_BATCH, 'agent-2 main idle', inBatch('agent_state_changed', agent2.filePath, (p) => p?.state === 'idle'))
      await mainTurn
      await waitForFinishedNotice(ctx, agent2.filePath, 'Main task done.')
      let from = renderer.sends.length
      onBatch(mainIdle)
      expect(renderer.sends, 'main: sent on its turn end').toHaveLength(from + 1)
      await sendsSettled(from)
      await ctx.waitForPush(IPC.BACKGROUND_AGENT_EVENT_BATCH, 'agent-2 main idle after the queued message', inBatch('agent_state_changed', agent2.filePath, (p) => p?.state === 'idle'))
      await waitForFinishedNotice(ctx, agent2.filePath, 'Main got the queued note.')

      // critic's turn ends: its own transition (the busy count alone would not say which loop).
      holds.critic.reply.open()
      const criticIdle = await ctx.waitForPush(IPC.BACKGROUND_AGENT_EVENT_BATCH, 'agent-2 critic idle', inBatch('agent_loop_state_changed', agent2.filePath, (p) => p?.loop === 'critic' && p?.state === 'idle'))
      await criticTurn
      from = renderer.sends.length
      onBatch(criticIdle)
      expect(renderer.sends, 'critic: sent on its turn end').toHaveLength(from + 1)
      await sendsSettled(from)
      await ctx.waitForPush(IPC.BACKGROUND_AGENT_EVENT_BATCH, 'agent-2 critic idle after the queued message', inBatch('agent_loop_state_changed', agent2.filePath, (p) => p?.loop === 'critic' && p?.state === 'idle'))
      expect(queuedLoops(useMessageQueueStore.getState(), agent2.filePath)).toEqual([])

      // Back to agent-2: the re-attach answers main's state and every inner
      // loop's; the renderer's re-attach delivery finds nothing left.
      const reopened = await openAgent(ctx, agent2.filePath)
      expect(reopened.agentWasRunning).toBe(true)
      const started = await ctx.invoke<{ agentState: string; loopStates: Record<string, string> }>(IPC.AGENT_START)
      expect(started).toMatchObject({ agentState: 'idle', loopStates: { critic: 'idle' } })
      from = renderer.sends.length
      deliverSettledQueues(agent2.filePath, { main: started.agentState, ...started.loopStates }, started.agentState)
      expect(renderer.sends, 'sent again on the re-attach').toHaveLength(from)
      const chat = [['user', 'Long main task.'], ['context', 'system_prompt'], ['text', 'Main task done.'], ['user', 'Queued for main.'], ['text', 'Main got the queued note.']]
      expect(chatLines(reopened.batch!.chat.uiLog)).toEqual(chat)
      expect(await readChat(ctx)).toEqual(chat)
      expect(await readChat(ctx, { loop: 'critic' })).toEqual([['user', 'Long critic task.'], ['context', 'system_prompt'], ['text', 'Critic task done.'], ['user', 'Queued for critic.'], ['text', 'Critic got the queued note.']])
      await ctx.invoke(IPC.AGENT_STOP)
    } finally {
      holds.main.reply.open()
      holds.critic.reply.open()
      holds = null
      renderer.restore()
      useMessageQueueStore.setState({ queues: {} })
    }
  },
  check(run) {
    // Before the switch agent-2 is the open agent, after it a background one.
    expect(agentEvents(run)).toEqual([
      'context system_prompt', 'state thinking', 'usage estimate',
      'critic: context system_prompt', 'critic: state thinking', 'critic: usage estimate',
    ])
    expect(backgroundEvents(run)).toEqual([
      'agent-2 started active, critic active', 'agent-2 busy loops 1',
      'agent-2 usage', 'agent-2 turn "Main task done."', 'agent-2 state idle',
      'agent-2 state active', 'agent-2 usage estimate', 'agent-2 usage', 'agent-2 turn "Main got the queued note."', 'agent-2 state idle',
      'agent-2 critic: state idle', 'agent-2 busy loops 0',
      'agent-2 critic: state active', 'agent-2 busy loops 1', 'agent-2 critic: state idle', 'agent-2 busy loops 0',
      'agent-2 stopped',
    ])
    // Each message once, in its own loop of its own agent.
    expect(storedChat(run, 'agent-1')).toEqual([])
    expect(storedChat(run, 'agent-2')).toEqual([
      'user "Long main task."', 'user [system_prompt]', 'critic: user "Long critic task."', 'critic: user [system_prompt]',
      'assistant "Main task done."', 'user "Queued for main."', 'assistant "Main got the queued note."',
      'critic: assistant "Critic task done."', 'critic: user "Queued for critic."', 'critic: assistant "Critic got the queued note."',
    ])
  },
}

export const failedSendScenario: Scenario = {
  name: 'failed-send',
  description:
    'Sends that are refused: to the open agent before it runs (main and its inner loop critic), and to another agent that is not running. Each is only answered (the renderer shows "Not sent"); then the open agent starts and the retried sends go through.',
  fixtures: [
    { name: 'agent-1', loops: [{ name: 'critic', goal: 'Review what agent-1 writes.', enabled: true, autostart: false, tools: [] }] },
    { name: 'agent-2' },
  ],
  quietMs: 1000,
  llm: (req) => (req.isPreflight ? { text: 'ok' } : { text: said(req, 'To the critic.') ? 'Critic got it this time.' : 'Got it this time.' }),
  async run(ctx) {
    const agent1 = ctx.agent('agent-1')
    const agent2 = ctx.agent('agent-2')
    await openAgent(ctx, agent1.filePath)
    for (const send of [
      { userMessage: 'Before the start.', filePath: agent1.filePath },
      { userMessage: 'To the critic.', filePath: agent1.filePath, loop: 'critic' },
      { userMessage: 'To a stopped agent.', filePath: agent2.filePath },
      { userMessage: 'To a stopped loop.', filePath: agent1.filePath, loop: 'main' },
    ]) expect(await ctx.refused(IPC.AGENT_INVOKE, send)).toMatchObject({ error: 'Agent not running' })
    await ctx.invoke(IPC.AGENT_START, { filePath: agent1.filePath, hasUserMessage: true })
    await ctx.invoke(IPC.AGENT_INVOKE, { userMessage: 'Before the start.', filePath: agent1.filePath })
    await ctx.waitForPush(IPC.AGENT_EVENT, 'turn complete', isEvent('turn_complete'))
    await ctx.waitForPush(IPC.AGENT_EVENT, 'back to idle', isState('idle'))
    await ctx.invoke(IPC.AGENT_INVOKE, { userMessage: 'To the critic.', filePath: agent1.filePath, loop: 'critic' })
    await ctx.waitForPush(IPC.AGENT_EVENT, 'critic turn complete', isEvent('turn_complete', 'critic'))
    await ctx.waitForPush(IPC.AGENT_EVENT, 'critic back to idle', isState('idle', 'critic'))
    expect(await readChat(ctx)).toEqual([['user', 'Before the start.'], ['context', 'system_prompt'], ['text', 'Got it this time.']])
    expect(await readChat(ctx, { loop: 'critic' })).toEqual([['user', 'To the critic.'], ['context', 'system_prompt'], ['text', 'Critic got it this time.']])
    await ctx.invoke(IPC.AGENT_STOP)
  },
  check(run) {
    // The refused sends left nothing: no event, no model request, no stored message.
    const turn = (text: string) => ['context system_prompt', 'state thinking', 'usage estimate', `text "${text}"`, 'usage', `turn "${text}"`, 'state idle']
    expect(agentEvents(run)).toEqual([...turn('Got it this time.'), ...turn('Critic got it this time.').map((l) => `critic: ${l}`)])
    expect(run.llm.filter((r) => !r.isPreflight)).toHaveLength(2)
    expect(storedChat(run, 'agent-1')).toEqual([
      'user "Before the start."', 'user [system_prompt]', 'assistant "Got it this time."',
      'critic: user "To the critic."', 'critic: user [system_prompt]', 'critic: assistant "Critic got it this time."',
    ])
    expect(storedChat(run, 'agent-2')).toEqual([])
  },
}

export const QUEUE_SCENARIOS: readonly Scenario[] = [queuedAcrossSwitchScenario, failedSendScenario]
