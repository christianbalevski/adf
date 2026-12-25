import { expect } from 'vitest'
import { IPC } from '../../../src/shared/constants/ipc-channels'
import { agentEvents, pushed, rows, storedChat, storedConfig } from '../harness/checks'
import { isEvent, isState, readChat } from '../harness/renderer'
import type { Scenario } from '../harness/scenario'

type CommandReply = { success: boolean; status?: string; code?: string }
type Event = { type?: string; payload?: { category?: string; content?: string; state?: string } }

export const agentCommandScenario: Scenario = {
  name: 'agent-command',
  description: 'Owner commands run without a model turn, deny restricted config writes until elevated, and replay all three outcomes as user text at the next chat.',
  fixtures: [{ name: 'agent-1', commands: [
    { name: 'echo', description: 'Echo args', lambda: 'lib/commands.ts:echo' },
    { name: 'cfg', description: 'Update description', lambda: 'lib/commands.ts:cfg' },
  ], files: { 'lib/commands.ts': `export function echo({ args }) { return args }
export async function cfg() { return await adf.sys_update_config({ path: 'description', value: 'Command updated description' }) }` } }],
  quietMs: 1000,
  // The denied command.
  warnings: ['agent-1 run'],
  llm: req => {
    if (req.isPreflight) return { text: 'ok' }
    const records = req.messages.filter(m => m.text.includes('[Owner command] '))
    expect(records, JSON.stringify(req.messages)).toHaveLength(3)
    expect(records.every(m => m.role === 'user' && !m.toolCalls && !m.toolCallId)).toBe(true)
    return { text: 'I can see all three command outcomes.' }
  },
  async run(ctx) {
    const { filePath } = ctx.agent('agent-1')
    await ctx.invoke(IPC.FILE_OPEN, { filePath })
    await ctx.invoke(IPC.DOC_GET_BATCH)
    await ctx.invoke(IPC.AGENT_START, { filePath, hasUserMessage: true })
    for (const [name, authorize, requestId, status] of [
      ['echo', false, 'echo-1', 'ok'], ['cfg', false, 'cfg-1', 'denied'], ['cfg', true, 'cfg-2', 'ok'],
    ] as const) {
      const res = await ctx.invoke<CommandReply>(IPC.AGENT_RUN_COMMAND, { filePath, loop: 'main', name, args: name === 'echo' ? 'hi' : '', authorize, requestId })
      expect(res).toMatchObject({ success: true, status })
      await ctx.waitForPush(IPC.AGENT_EVENT, `${requestId} recorded`, p => {
        const event = p as Event
        return event.type === 'context_injected' && event.payload?.content?.includes(`"id":"${requestId}"`) === true
      })
    }
    expect(await ctx.refused(IPC.AGENT_RUN_COMMAND, { filePath, name: 'nope', args: '', authorize: false, requestId: 'nope-1' })).toMatchObject({ success: false, code: 'command_not_found', error: 'No command "/nope" on this agent. Add it under Commands in the agent\'s config.' })
    await ctx.invoke(IPC.AGENT_INVOKE, { filePath, userMessage: 'What happened? /echo !authorize is just chat text.' })
    await ctx.waitForPush(IPC.AGENT_EVENT, 'chat complete', isEvent('turn_complete'))
    await ctx.waitForPush(IPC.AGENT_EVENT, 'idle', isState('idle'))
    expect(await readChat(ctx)).toEqual([
      ['context', 'owner_command'], ['context', 'owner_command'], ['context', 'owner_command'],
      ['user', 'What happened? /echo !authorize is just chat text.'], ['context', 'system_prompt'], ['text', 'I can see all three command outcomes.'],
    ])
    await ctx.invoke(IPC.DOC_GET_BATCH)
    await ctx.invoke(IPC.AGENT_STOP)
  },
  check(run, ctx) {
    expect(agentEvents(run)).toEqual([
      'context owner_command', 'context owner_command', 'context owner_command',
      'context system_prompt', 'state thinking', 'usage estimate', 'text "I can see all three command outcomes."', 'usage',
      'turn "I can see all three command outcomes."', 'state idle',
    ])
    const reread = run.steps.flatMap((s) => (s.kind === 'invoke' && s.channel === IPC.DOC_GET_BATCH ? [s.result as { configRevision?: number }] : [])).at(-1)!
    // Only the authorized command changed the config, and the open agent hears of it once.
    expect(pushed(run, IPC.DOC_AGENT_CONFIG_CHANGED)).toMatchObject([{ filePath: ctx.agent('agent-1').filePath, config: { description: 'Command updated description' }, revision: reread.configRevision }])
    expect(reread.configRevision).toEqual(expect.any(Number))
    expect(storedConfig(run, 'agent-1')).toMatchObject({ description: 'Command updated description' })
    expect(storedChat(run, 'agent-1')).toHaveLength(6)
    expect(rows<{ origin: string; message: string }>(run, 'agent-1', 'adf_logs').map((r) => `${r.origin} ${r.message.split(' ')[0]}`)).toEqual(['command ok', 'command denied', 'command ok'])
  },
}
export const COMMAND_SCENARIOS = [agentCommandScenario]
