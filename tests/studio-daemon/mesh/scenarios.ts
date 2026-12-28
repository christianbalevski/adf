import { basename } from 'node:path'
import { expect } from 'vitest'
import { IPC } from '../../../src/shared/constants/ipc-channels'
import { agentEvents, backgroundEvents, pushed, pushedDuring, rows, storedChat } from '../harness/checks'
import { FIXTURE_IDS } from '../harness/fixtures'
import type { LlmRequestView } from '../harness/mock-llm'
import { inBatch } from '../harness/renderer'
import type { RunRecord } from '../harness/run-record'
import { waitForFinishedNotice, type Scenario, type ScenarioContext } from '../harness/scenario'

/**
 * Mesh, fleet map and emergency stop, each the renderer's own call sequence
 * (preload `window.adfApi` → channel).
 *
 * Two agents run and a third does not, in a tracked folder, with the mesh
 * on: the fleet map shows two live tiles and one ghost. An agent starts the
 * way the sidebar starts one: open it, then start it; opening the second
 * moves the first to the background.
 */

async function openAndStart(ctx: ScenarioContext, filePath: string): Promise<void> {
  await ctx.invoke(IPC.FILE_OPEN, { filePath })
  await ctx.invoke(IPC.AGENT_START, { filePath, hasUserMessage: false })
}

/** agent-1 and agent-2 running (agent-2 in the foreground), agent-3 stopped. */
async function twoRunningOneStopped(ctx: ScenarioContext): Promise<void> {
  const a1 = ctx.agent('agent-1').filePath
  await openAndStart(ctx, a1)
  await openAndStart(ctx, ctx.agent('agent-2').filePath)
  await ctx.waitForPush(IPC.BACKGROUND_AGENT_EVENT_BATCH, 'agent-1 runs in the background', inBatch('agent_started', a1))
}

type Fleet = { running: boolean; agents: Array<{ filePath: string; state: string; online: boolean }> }
/** MESH_FLEET_STATUS, one line per agent: `agent-1 idle online`. */
async function fleet(ctx: ScenarioContext): Promise<{ running: boolean; agents: string[] }> {
  const { running, agents } = await ctx.invoke<Fleet>(IPC.MESH_FLEET_STATUS)
  return { running, agents: fleetLines(agents) }
}
const fleetLines = (agents: Fleet['agents']) => agents.map((a) => `${basename(a.filePath, '.adf')} ${a.state} ${a.online ? 'online' : 'offline'}`)
const joinedOrLeft = (run: RunRecord) => pushed<{ type: string; payload: { filePath: string } }>(run, IPC.MESH_EVENT)
  .filter((e) => /^agent_(joined|left)$/.test(e.type)).map((e) => `${basename(e.payload.filePath, '.adf')} ${e.type}`)

const MESH_SETTINGS = (env: { agentsDir: string }) => ({ meshEnabled: true, trackedDirectories: [env.agentsDir] })
const THREE = [{ name: 'agent-1' }, { name: 'agent-2' }, { name: 'agent-3' }] as const

export const fleetMapScenario: Scenario = {
  name: 'fleet-map',
  description:
    'agent-1 and agent-2 running, agent-3 stopped, in a tracked folder with the mesh on. The fleet map polls, then hibernates agent-1 and agent-3 (offline).',
  fixtures: THREE,
  settings: MESH_SETTINGS,
  quietMs: 1000,
  held: ['agent-1', 'agent-2'],
  async run(ctx) {
    await twoRunningOneStopped(ctx)
    const a1 = ctx.agent('agent-1').filePath
    const a2 = ctx.agent('agent-2').filePath
    const a3 = ctx.agent('agent-3').filePath
    const lines = ['agent-1 idle online', 'agent-2 idle online', 'agent-3 off offline']
    expect(await fleet(ctx)).toEqual({ running: true, agents: lines })
    const poll = await ctx.invoke<{ fleet: Fleet; debug: { foregroundAgents: unknown[]; backgroundAgents: unknown[] } }>(IPC.MESH_MAP_POLL, { sinceSeq: undefined })
    expect(fleetLines(poll.fleet.agents)).toEqual(lines)
    expect(poll).toMatchObject({
      debug: { running: true, backgroundAgents: [{ filePath: a1, hasMessaging: true }], foregroundAgents: [{ filePath: a2, hasMessaging: true }], messageLog: [] },
      peers: [],
    })
    expect(await ctx.invoke(IPC.MESH_STATUS)).toMatchObject({
      running: true,
      agents: [a1, a2].map((filePath, i) => ({
        filePath, handle: `agent-${i + 1}`, agentId: FIXTURE_IDS[i === 0 ? 'agent-1' : 'agent-2'], did: expect.stringMatching(/^did:key:/),
        state: 'idle', participating: true, canReceive: true, visibility: 'localhost',
      })),
    })
    expect(await ctx.invoke(IPC.MESH_TOKEN_BURN)).toMatchObject({ perAgent: {}, fleet: { totalTokens: 0 } })
    expect(await ctx.invoke(IPC.MESH_SET_AGENT_STATE, { filePaths: [a1, a3], state: 'hibernate' }))
      .toMatchObject({ updated: [a1], failed: [{ filePath: a3, error: 'agent offline' }] })
    await ctx.waitForPush(IPC.BACKGROUND_AGENT_EVENT_BATCH, 'agent-1 hibernates', inBatch('agent_state_changed', a1, (p) => p.state === 'hibernate'))
    expect((await fleet(ctx)).agents).toEqual(['agent-1 hibernate online', 'agent-2 idle online', 'agent-3 off offline'])
  },
  check(run) {
    expect(joinedOrLeft(run)).toEqual(['agent-1 agent_joined', 'agent-2 agent_joined'])
    expect(backgroundEvents(run)).toEqual(['agent-1 started idle', 'agent-1 state hibernate'])
    expect(agentEvents(run)).toEqual([])
  },
}

export const emergencyStopScenario: Scenario = {
  name: 'emergency-stop',
  description:
    'agent-1 and agent-2 running, agent-3 stopped, mesh on. Emergency stop: every agent stops and the mesh goes down; the status reads after it show all three off.',
  fixtures: THREE,
  settings: MESH_SETTINGS,
  quietMs: 1000,
  async run(ctx) {
    await twoRunningOneStopped(ctx)
    // The renderer resets its agent, mesh and background stores after the call (StatusBar).
    expect(await ctx.invoke(IPC.EMERGENCY_STOP)).toMatchObject({ success: true, stoppedAgents: 2 })
    expect(await ctx.invoke(IPC.AGENT_STATUS)).toMatchObject({ running: false, state: 'stopped' })
    expect(await fleet(ctx)).toEqual({ running: false, agents: ['agent-1 off offline', 'agent-2 off offline', 'agent-3 off offline'] })
  },
  check(run, ctx) {
    expect(joinedOrLeft(run)).toEqual(['agent-1 agent_joined', 'agent-2 agent_joined', 'agent-1 agent_left', 'agent-2 agent_left'])
    // The turns are aborted first, before the agents unload.
    expect(backgroundEvents(run)).toEqual(['agent-1 started idle', 'agent-1 state off', 'agent-1 stopping', 'agent-1 stopped'])
    // Answered once the agents are down.
    expect(pushedDuring(run, IPC.EMERGENCY_STOP, IPC.BACKGROUND_AGENT_EVENT_BATCH, inBatch('agent_stopped', ctx.agent('agent-1').filePath))).toEqual([true])
  },
}

/**
 * The receiving agent's inbox trigger waits this long after the message: its
 * turn starts after the sender's turn has ended, so the two agents' model
 * requests never interleave (agent-1's turn takes about 1 s with the mock
 * model's streamed replies).
 */
const INBOX_DEBOUNCE_MS = 3000
/** agent-1's requests carry the chat; every other one is agent-2's inbox turn. */
const fromAgent1 = (req: LlmRequestView) => req.messages.some((m) => m.text.includes('Tell agent-2 hello.'))

export const meshMessageTurnScenario: Scenario = {
  name: 'mesh-message-turn',
  description:
    'agent-2 running in the background, agent-1 open and running, mesh on. A chat asks agent-1 to message agent-2 (msg_send to its handle); the message reaches agent-2\'s inbox and its on_inbox trigger runs a turn in agent-2.',
  fixtures: [
    { name: 'agent-1' },
    { name: 'agent-2', triggers: { on_inbox: { enabled: true, targets: [{ scope: 'agent', debounce_ms: INBOX_DEBOUNCE_MS }] } } },
  ],
  settings: MESH_SETTINGS,
  llm: (req) => {
    if (req.isPreflight) return { text: 'ok' }
    if (!fromAgent1(req)) return { text: 'Got it.' }
    if (req.last?.role === 'tool') return { text: 'Sent.' }
    return { toolCalls: [{ name: 'msg_send', arguments: { recipient: 'agent-2', content: 'Hello from agent-1.' } }] }
  },
  // agent-2's reply streams to a background agent: no deltas to measure.
  shownStream: fromAgent1,
  quietMs: 1000,
  held: ['agent-1', 'agent-2'],
  async run(ctx) {
    const a2 = ctx.agent('agent-2').filePath
    await openAndStart(ctx, a2)
    const a1 = ctx.agent('agent-1').filePath
    await openAndStart(ctx, a1)
    await ctx.waitForPush(IPC.BACKGROUND_AGENT_EVENT_BATCH, 'agent-2 runs in the background', inBatch('agent_started', a2))
    // No wait for the mesh server: the daemon binds it when the first agent
    // registers (daemon/index.ts ensureMeshServer), so the message names the
    // bound port in reply_to, return_path and card, as Studio's does.
    await ctx.invoke(IPC.AGENT_INVOKE, { userMessage: 'Tell agent-2 hello.', filePath: a1 })
    await ctx.waitForPush(IPC.BACKGROUND_AGENT_EVENT_BATCH, 'agent-2 answered the message', inBatch('turn_complete', a2))
    await waitForFinishedNotice(ctx, a2, 'Got it.')
  },
  check(run, ctx) {
    expect(agentEvents(run)).toEqual([
      'context system_prompt', 'context dynamic_instructions', 'state thinking', 'usage estimate', 'usage',
      'state tool_use', 'call msg_send', 'result msg_send',
      'state thinking', 'usage estimate', 'text "Sent."', 'usage', 'turn "Sent."', 'state idle',
    ])
    expect(backgroundEvents(run)).toEqual([
      'agent-2 started idle', 'agent-2 state active', 'agent-2 usage estimate', 'agent-2 usage', 'agent-2 turn "Got it."', 'agent-2 state idle',
    ])
    expect(joinedOrLeft(run)).toEqual(['agent-2 agent_joined', 'agent-1 agent_joined'])
    // Routed, sent and received once, as the same signed message.
    expect(pushed<{ type: string }>(run, IPC.MESH_EVENT).filter((e) => e.type === 'message_routed'))
      .toMatchObject([{ payload: { filePath: ctx.agent('agent-1').filePath, toFilePaths: [ctx.agent('agent-2').filePath] } }])
    type Message = { message_id: string; from: string; to: string }
    const sent = rows<Message>(run, 'agent-1', 'adf_outbox')
    expect(sent).toMatchObject([{ content: 'Hello from agent-1.', status: 'delivered' }])
    const { message_id, from, to } = sent[0]
    const received = rows<Message & { meta: string }>(run, 'agent-2', 'adf_inbox')
    expect(received).toMatchObject([{ message_id, from, to, content: 'Hello from agent-1.', sender_alias: 'agent-1', source: 'mesh' }])
    expect(JSON.parse(received[0].meta)).toMatchObject({ message_verified: true, payload_verified: true })
    expect(storedChat(run, 'agent-1').at(-1)).toBe('assistant "Sent."')
    expect(storedChat(run, 'agent-2').at(-1)).toBe('assistant "Got it."')
  },
}

/** Every mesh scenario, in run order. */
export const MESH_SCENARIOS: readonly Scenario[] = [fleetMapScenario, emergencyStopScenario, meshMessageTurnScenario]
