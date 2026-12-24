/**
 * Studio's open agent (registerAllIpcHandlers through the parity harness):
 * events from a sys_lambda chain reach the agent's own umbilical bus with its
 * config id and the turn they ran in. The host builds the tools with the
 * file path; the bus is keyed by the config id.
 */
import { describe, expect, it } from 'vitest'
import { IPC } from '../../../src/shared/constants/ipc-channels'
import { resolve } from 'node:path'
import type { UmbilicalEvent } from '../../../src/main/runtime/umbilical-bus'
import { embeddedBackend } from '../harness/backend'
import { runScenario, type ParityScenario } from '../harness/scenario'

const files = {
  'lib/outer.ts': "export async function run() { return await adf.sys_lambda({ source: 'lib/inner.ts:run' }) }",
  'lib/inner.ts': "export async function run() { await adf.db_execute({ sql: 'CREATE TABLE IF NOT EXISTS local_t (v INTEGER)' }); await adf.db_execute({ sql: 'INSERT INTO local_t (v) VALUES (1)' }); return 'ok' }",
}

describe('parity: lambda events reach the open agent bus', () => {
  it('sys_lambda -> sys_lambda -> db_execute in a Studio turn', async () => {
    const events: UmbilicalEvent[] = []
    const scenario: ParityScenario = {
      name: 'lambda-bus-id-studio',
      description: 'A turn calls sys_lambda, whose lambda calls sys_lambda, whose lambda writes the database.',
      fixtures: [{ name: 'agent-1', enableTools: ['sys_lambda', 'db_execute'], files }],
      quietMs: 500,
      llm: (req) => {
        if (req.isPreflight) return { text: 'ok' }
        if (req.last?.role === 'tool') return { text: 'done' }
        return { toolCalls: [{ name: 'sys_lambda', arguments: { source: 'lib/outer.ts:run' } }] }
      },
      async run(ctx) {
        const agent = ctx.agent('agent-1')
        await ctx.invoke(IPC.FILE_OPEN, { filePath: agent.filePath })
        await ctx.invoke(IPC.AGENT_START, { filePath: agent.filePath, hasUserMessage: true })
        // The backend loads main after vi.resetModules(): its bus registry is
        // the module instance imported now, not one imported at the top.
        const { getUmbilicalBus } = (await import(/* @vite-ignore */ resolve(__dirname, '../../../src/main/runtime/umbilical-bus.ts'))) as typeof import('../../../src/main/runtime/umbilical-bus')
        const bus = getUmbilicalBus(agent.id)
        expect(bus).toBeTruthy()
        const unsubscribe = bus!.subscribe(e => { events.push(e) })
        try {
          await ctx.invoke(IPC.AGENT_INVOKE, { userMessage: 'run it', filePath: agent.filePath })
        } finally {
          unsubscribe()
        }
        await ctx.invoke(IPC.AGENT_STOP)
        const mine = events.filter(e => e.event_type.startsWith('lambda.') || e.event_type === 'db.write')
        expect(mine.map(e => e.event_type)).toEqual([
          'lambda.started', 'lambda.started', 'db.write', 'db.write', 'lambda.completed', 'lambda.completed',
        ])
        for (const e of mine) expect(e.agent_id).toBe(agent.id)
        const turns = new Set(mine.map(e => e.turn_id))
        expect(turns.size).toBe(1)
        expect([...turns][0]).toEqual(expect.any(String))
        expect(agent.filePath).not.toBe(agent.id)
      },
    }
    await runScenario(scenario, embeddedBackend)
  }, 120_000)
})
