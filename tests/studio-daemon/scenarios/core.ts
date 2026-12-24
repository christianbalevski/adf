import { expect } from 'vitest'
import { IPC } from '../../../src/shared/constants/ipc-channels'
import { agentEvents, backgroundEvents, hashOf, pushedDuring, storedChat, storedFiles } from '../harness/checks'
import { MOCK_PROVIDER_ID } from '../harness/fixtures'
import { MOCK_MODEL_ID } from '../harness/mock-llm'
import { isEvent, isState, openAgent, readChat } from '../harness/renderer'
import type { Scenario } from '../harness/scenario'

/**
 * Open an agent, start it, and run one chat turn with a tool call. Each is
 * the renderer's own call sequence for that flow (preload `window.adfApi` →
 * channel), including the reads the renderer makes after it.
 */

export const openAgentScenario: Scenario = {
  name: 'open-agent',
  description: 'Open agent-1 from disk without starting it, as the sidebar does.',
  fixtures: [{ name: 'agent-1' }],
  quietMs: 1000,
  async run(ctx) {
    const { filePath } = ctx.agent('agent-1')
    expect(await openAgent(ctx, filePath)).toMatchObject({ agentWasRunning: false, batch: { document: expect.stringContaining('# agent-1') } })
    expect(await ctx.invoke(IPC.FILE_GET_CURRENT)).toMatchObject({ filePath, agentRunning: false })
    expect(await ctx.invoke(IPC.AGENT_STATUS)).toMatchObject({ running: false, state: 'stopped' })
  },
  check(run) {
    // Opening starts nothing: no event, no model request, no chat.
    expect([...agentEvents(run), ...backgroundEvents(run)]).toEqual([])
    expect(run.llm).toEqual([])
    expect(storedChat(run, 'agent-1')).toEqual([])
  },
}

export const startAgentScenario: Scenario = {
  name: 'start-agent',
  description:
    'Open agent-1 (start_in_state left at its default, active), start it, let the startup turn finish, then stop it.',
  fixtures: [{ name: 'agent-1', startInState: 'active' }],
  quietMs: 1000,
  llm: (req) => (req.isPreflight ? { text: 'ok' } : { text: 'Started and ready.' }),
  async run(ctx) {
    const { filePath } = ctx.agent('agent-1')
    await openAgent(ctx, filePath)
    expect(await ctx.invoke(IPC.AGENT_START, { filePath, hasUserMessage: false })).toMatchObject({ agentState: 'active', sessionId: expect.any(String) })
    await ctx.waitForPush(IPC.AGENT_EVENT, 'startup turn complete', isEvent('turn_complete'))
    await ctx.waitForPush(IPC.AGENT_EVENT, 'back to idle', isState('idle'))
    expect(await ctx.invoke(IPC.AGENT_STATUS)).toMatchObject({ running: true, state: 'idle' })
    await ctx.invoke(IPC.AGENT_STOP)
    expect(await ctx.invoke(IPC.AGENT_STATUS)).toMatchObject({ running: false, state: 'stopped' })
    expect(await ctx.invoke(IPC.FILE_GET_CURRENT)).toMatchObject({ filePath, agentRunning: false })
  },
  check(run) {
    expect(agentEvents(run)).toEqual([
      'trigger', 'context system_prompt', 'state thinking', 'usage estimate',
      'text "Started and ready."', 'usage', 'turn "Started and ready."', 'state idle',
    ])
    expect(backgroundEvents(run)).toEqual([])
    expect(storedChat(run, 'agent-1')).toEqual([
      expect.stringMatching(/^user "Agent started\./), 'user [system_prompt]', 'assistant "Started and ready."',
    ])
  },
}

export const chatToolCallScenario: Scenario = {
  name: 'chat-tool-call',
  description:
    'Start agent-1 idle, send one chat message; the model calls fs_write, then answers. Read back the chat and the written file.',
  fixtures: [{ name: 'agent-1' }],
  quietMs: 1000,
  held: ['agent-1'],
  llm: (req) => {
    if (req.isPreflight) return { text: 'ok' }
    if (req.last?.role === 'tool') return { text: 'Wrote note.md.' }
    return { toolCalls: [{ name: 'fs_write', arguments: { mode: 'write', path: 'note.md', content: 'hello from agent-1' } }] }
  },
  async run(ctx) {
    const { filePath } = ctx.agent('agent-1')
    await openAgent(ctx, filePath)
    expect(await ctx.invoke(IPC.AGENT_START, { filePath, hasUserMessage: true })).toMatchObject({ agentState: 'idle' })
    await ctx.invoke(IPC.AGENT_INVOKE, { userMessage: 'Write a note.', filePath })
    await ctx.waitForPush(IPC.AGENT_EVENT, 'turn complete', isEvent('turn_complete'))
    await ctx.waitForPush(IPC.AGENT_EVENT, 'back to idle', isState('idle'))
    expect(await readChat(ctx)).toEqual([
      ['user', 'Write a note.'], ['context', 'system_prompt'], ['tool_call', expect.stringMatching(/^fs_write\(/)],
      ['tool_result', 'Successfully wrote "note.md" (18 characters)'], ['text', 'Wrote note.md.'],
    ])
    expect(await ctx.invoke(IPC.DOC_READ_INTERNAL_FILE, { path: 'note.md', binaryContent: false }))
      .toMatchObject({ content: 'hello from agent-1', binary: false, mimeType: 'text/markdown', size: 18, revision: expect.any(Number) })
    expect(await ctx.invoke(IPC.AGENT_STATUS)).toMatchObject({ running: true, state: 'idle' })
  },
  check(run) {
    expect(agentEvents(run)).toEqual([
      'context system_prompt', 'state thinking', 'usage estimate', 'usage',
      'state tool_use', 'call fs_write', 'file note.md "hello from agent-1"', 'result fs_write',
      'state thinking', 'usage estimate', 'text "Wrote note.md."', 'usage', 'turn "Wrote note.md."', 'state idle',
    ])
    expect(backgroundEvents(run)).toEqual([])
    // The send is answered once its turn is over.
    expect(pushedDuring(run, IPC.AGENT_INVOKE, IPC.AGENT_EVENT, isEvent('turn_complete'))).toEqual([true])
    expect(run.llm.filter((r) => !r.isPreflight).map((r) => [r.model, r.last?.role])).toEqual([[MOCK_MODEL_ID, 'user'], [MOCK_MODEL_ID, 'tool']])
    expect(run.llm.at(-1)).toMatchObject({ system: expect.stringContaining('mind.md'), tools: expect.arrayContaining(['fs_write']) })
    expect(storedChat(run, 'agent-1')).toEqual([
      'user "Write a note."', 'user [system_prompt]', 'assistant call fs_write', 'user result', 'assistant "Wrote note.md."',
    ])
    expect(storedFiles(run, 'agent-1')['note.md']).toBe(hashOf('hello from agent-1'))
    expect(Object.values(run.state.userDataJson['token-usage.json'] as Record<string, unknown>))
      .toEqual([{ [MOCK_PROVIDER_ID]: { [MOCK_MODEL_ID]: expect.objectContaining({ input: 200, output: 20 }) } }])
  },
}

export const CORE_SCENARIOS: readonly Scenario[] = [openAgentScenario, startAgentScenario, chatToolCallScenario]
