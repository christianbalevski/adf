/**
 * Events produced by sys_code, sys_lambda and system-scope lambdas (and every
 * event emitted inside them) carry the agent's config id and reach that
 * agent's umbilical bus, through the daemon builder. Sandbox ids stay keyed by
 * the host's id (the file path).
 */
import { copyFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { AgentRuntimeBuilder } from '../../../src/main/runtime/agent-runtime-builder'
import { CodeSandboxService } from '../../../src/main/runtime/code-sandbox'
import { createHeadlessAgent, MockLLMProvider } from '../../../src/main/runtime/headless'
import { createDispatch, createEvent } from '../../../src/shared/types/adf-event.types'
import type { CreateMessageOptions, LLMProvider } from '../../../src/main/providers/provider.interface'
import type { LLMResponse } from '../../../src/shared/types/provider.types'
import { clearAllUmbilicalBuses, ensureUmbilicalBus, type UmbilicalEvent } from '../../../src/main/runtime/umbilical-bus'

const CALLS: Record<string, { name: string; input: Record<string, unknown> }> = {
  code: { name: 'sys_code', input: { code: "await adf.db_execute({ sql: 'INSERT INTO local_t (v) VALUES (1)' })" } },
  lambda: { name: 'sys_lambda', input: { source: 'lib/outer.ts:run' } },
  dbexec: { name: 'db_execute', input: { sql: 'INSERT INTO local_t (v) VALUES (2)' } },
}

/** Calls the tool named by the latest user text once, then ends the turn. */
class ScriptProvider implements LLMProvider {
  readonly name = 'script'
  readonly modelId = 'script-v1'
  private n = 0
  async createMessage(opts: CreateMessageOptions): Promise<LLMResponse> {
    const msgs = (opts as unknown as { messages: Array<{ role: string; content: unknown }> }).messages
    const last = msgs[msgs.length - 1]
    const blocks = Array.isArray(last?.content) ? last.content as Array<Record<string, unknown>> : []
    const done = { id: `d${this.n++}`, content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } as LLMResponse
    if (blocks.some(b => b.type === 'tool_result')) return done
    const text = typeof last?.content === 'string' ? last.content : blocks.map(b => String(b.text ?? '')).join(' ')
    const key = Object.keys(CALLS).find(k => text.includes(`CASE:${k}`))
    if (!key) return done
    const call = CALLS[key]
    return {
      id: `t${this.n++}`,
      content: [{ type: 'tool_use', id: `tu${this.n}`, name: call.name, input: call.input }],
      stop_reason: 'tool_use',
      usage: { input_tokens: 1, output_tokens: 1 },
    } as LLMResponse
  }
  async validateConfig() { return { valid: true } }
}

const TOOLS = ['sys_code', 'sys_lambda', 'db_execute', 'fs_write', 'fs_read']

function seed(name: string, patch: Record<string, unknown> = {}): { filePath: string; id: string } {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'adf-bus-id-')))
  const filePath = join(dir, `${name}.adf`)
  const created = createHeadlessAgent({
    filePath, name, provider: new MockLLMProvider(),
    createOptions: { tools: TOOLS.map(t => ({ name: t, enabled: true, visible: true, restricted: false })) },
  })
  const ws = created.workspace
  ws.writeFile('lib/outer.ts', "export async function run() { return await adf.sys_lambda({ source: 'lib/inner.ts:run' }) }")
  ws.writeFile('lib/inner.ts', "export async function run() { await adf.db_execute({ sql: 'INSERT INTO local_t (v) VALUES (3)' }); return 'ok' }")
  ws.writeFile('lib/timer.ts', "export async function onTimer() { await adf.db_execute({ sql: 'INSERT INTO local_t (v) VALUES (4)' }); return 'ok' }")
  ws.writeFile('lib/main.ts', "export async function main() { await adf.db_execute({ sql: 'INSERT INTO local_t (v) VALUES (5)' }); return 'ok' }")
  ws.writeFile('lib/tap.ts', "export async function onWrite() { return await adf.sys_lambda({ source: 'lib/inner.ts:run' }) }")
  if (Object.keys(patch).length) ws.setAgentConfig({ ...ws.getAgentConfig(), ...patch })
  const id = ws.getAgentConfig().id
  created.dispose()
  return { filePath: realpathSync.native(filePath), id }
}

type Built = Awaited<ReturnType<AgentRuntimeBuilder['build']>>
const live: Array<{ agent: Built; sandbox: CodeSandboxService }> = []

async function build(filePath: string, sandbox = new CodeSandboxService()) {
  const workspace = AdfWorkspace.open(filePath)
  const builder = new AgentRuntimeBuilder({ codeSandboxService: sandbox, podmanService: null })
  const agent = await builder.build({ workspace, filePath, config: workspace.getAgentConfig(), provider: new ScriptProvider() })
  live.push({ agent, sandbox })
  return { agent, workspace, sandbox }
}

function record(id: string): UmbilicalEvent[] {
  const events: UmbilicalEvent[] = []
  ensureUmbilicalBus(id).subscribe(e => { events.push(e) })
  return events
}

function chat(text: string) {
  return createEvent({ type: 'chat', source: 'test', data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text }], created_at: Date.now() } } })
}

const summary = (events: UmbilicalEvent[]) => events
  .filter(e => e.event_type.startsWith('lambda.') || e.event_type.startsWith('db.'))
  .map(e => ({ type: e.event_type, agent_id: e.agent_id, loop: e.loop, turn_id: e.turn_id, source: e.source }))

afterEach(async () => {
  for (const { agent, sandbox } of live.splice(0)) {
    try { await agent.disposeAsync() } catch { /* */ }
    try { sandbox.destroyAll() } catch { /* */ }
  }
  clearAllUmbilicalBuses()
})

async function setupTable(agent: Built) {
  // Create the table through the tool path the agent itself would use.
  const tool = agent.registry.get('db_execute')!
  await tool.execute({ sql: 'CREATE TABLE IF NOT EXISTS local_t (v INTEGER)' }, agent.workspace)
}

describe('lambda and inner-loop events reach the agent bus', () => {
  it('cases 1-4 through the daemon builder', async () => {
    const { filePath, id } = seed('bus-a')
    const { agent } = await build(filePath)
    await setupTable(agent)
    const events = record(id)
    // Diagnostic only: a bus under the path shows where the missing events went.
    const pathEvents = process.env.BUS_ID_REPRO_OUT ? record(filePath) : []
    const out: Record<string, unknown> = {}
    const take = (label: string) => {
      out[label] = { config_id_bus: summary(events.splice(0)), file_path_bus: summary(pathEvents.splice(0)) }
    }

    await agent.dispatch(createDispatch(chat('CASE:code'), { scope: 'agent' }))
    take('1 sys_code -> db_execute')

    await agent.dispatch(createDispatch(createEvent({ type: 'timer', source: 'test', data: {} as never }), { scope: 'system', lambda: 'lib/timer.ts:onTimer' }))
    take('2 system-scope timer lambda -> db_execute')

    await agent.dispatch(createDispatch(chat('CASE:lambda'), { scope: 'agent' }))
    take('3 sys_lambda -> sys_lambda -> db_execute')

    const created = await agent.loopPool.createLoop({ name: 'side', enabled: true, tools: TOOLS } as never)
    out['4 createLoop'] = created
    const r1 = agent.loopPool.dispatchToLoop('side', createDispatch(chat('CASE:lambda'), { scope: 'agent' }))
    if (r1.ok) await r1.done
    take('4a inner loop -> sys_lambda -> sys_lambda -> db_execute')
    const r2 = agent.loopPool.dispatchToLoop('side', createDispatch(chat('CASE:dbexec'), { scope: 'agent' }))
    if (r2.ok) await r2.done
    take('4b inner loop -> db_execute')
    const r3 = agent.loopPool.dispatchToLoop('side', createDispatch(chat('CASE:code'), { scope: 'agent' }))
    if (r3.ok) await r3.done
    take('4c inner loop -> sys_code -> db_execute')

    out.rows = agent.workspace.querySQL('SELECT v FROM local_t')
    if (process.env.BUS_ID_REPRO_OUT) writeFileSync(process.env.BUS_ID_REPRO_OUT, `REPRO agent config id=${id} filePath=${filePath}\n` + JSON.stringify(out, null, 2))

    const L = 'lambda.started', C = 'lambda.completed', W = 'db.write'
    const check = (label: string, types: string[], loop: string | undefined, inTurn: boolean) => {
      const got = out[label] as { config_id_bus: ReturnType<typeof summary>; file_path_bus: unknown[] }
      expect(got.file_path_bus, label).toEqual([])
      expect(got.config_id_bus.map(e => e.type), label).toEqual(types)
      for (const e of got.config_id_bus) {
        expect(e.agent_id, label).toBe(id)
        expect(e.loop, label).toBe(loop)
      }
      const turns = new Set(got.config_id_bus.map(e => e.turn_id))
      expect(turns.size, label).toBe(1)
      if (inTurn) expect([...turns][0], label).toEqual(expect.any(String))
      else expect([...turns][0], label).toBeUndefined()
    }
    check('1 sys_code -> db_execute', [L, W, C], undefined, true)
    // A system-scope dispatch runs under the executor's dispatch turn id.
    check('2 system-scope timer lambda -> db_execute', [L, W, C], undefined, true)
    check('3 sys_lambda -> sys_lambda -> db_execute', [L, L, W, C, C], undefined, true)
    check('4a inner loop -> sys_lambda -> sys_lambda -> db_execute', [L, L, W, C, C], 'side', true)
    check('4b inner loop -> db_execute', [W], 'side', true)
    check('4c inner loop -> sys_code -> db_execute', [L, W, C], 'side', true)
  }, 60_000)

  it('two agents running lambdas at once: neither bus sees the other', async () => {
    const a = seed('bus-two-a'), b = seed('bus-two-b')
    const A = await build(a.filePath), B = await build(b.filePath)
    await setupTable(A.agent); await setupTable(B.agent)
    const ea = record(a.id), eb = record(b.id)
    await Promise.all([A, B].map(({ agent }) => Promise.all([
      agent.dispatch(createDispatch(chat('CASE:lambda'), { scope: 'agent' })),
      agent.dispatch(createDispatch(createEvent({ type: 'timer', source: 'test', data: {} as never }), { scope: 'system', lambda: 'lib/timer.ts:onTimer' })),
    ])))
    for (const [events, own] of [[ea, a.id], [eb, b.id]] as const) {
      const s = summary(events)
      expect(s.filter(e => e.type === 'db.write')).toHaveLength(2)
      expect(s.filter(e => e.type === 'lambda.started')).toHaveLength(3)
      expect(s.filter(e => e.type === 'lambda.completed')).toHaveLength(3)
      expect(new Set(s.map(e => e.agent_id))).toEqual(new Set([own]))
    }
  }, 60_000)

  it('a file renamed while stopped still delivers its lambda events', async () => {
    const { filePath, id } = seed('bus-moved')
    const moved = join(mkdtempSync(join(tmpdir(), 'adf-bus-id-moved-')), 'renamed.adf')
    copyFileSync(filePath, moved)
    rmSync(filePath, { force: true })
    const { agent } = await build(moved)
    await setupTable(agent)
    const events = record(id)
    await agent.dispatch(createDispatch(chat('CASE:lambda'), { scope: 'agent' }))
    expect(summary(events).map(e => [e.type, e.agent_id])).toEqual([
      ['lambda.started', id], ['lambda.started', id], ['db.write', id], ['lambda.completed', id], ['lambda.completed', id],
    ])
  }, 60_000)

  it('sandbox ids handed to the sandbox service are unchanged', async () => {
    const { filePath } = seed('bus-sandbox-ids')
    const sandbox = new CodeSandboxService()
    const ids: string[] = []
    const exec = sandbox.execute.bind(sandbox)
    const iso = sandbox.executeIsolated.bind(sandbox)
    vi.spyOn(sandbox, 'execute').mockImplementation((sid, ...rest) => { ids.push(`execute ${sid} agent=${(rest[4] as { agent?: string } | undefined)?.agent}`); return exec(sid, ...rest) })
    vi.spyOn(sandbox, 'executeIsolated').mockImplementation((sid, ...rest) => { ids.push(`isolated ${sid} agent=${(rest[4] as { agent?: string } | undefined)?.agent}`); return iso(sid, ...rest) })
    const { agent } = await build(filePath, sandbox)
    await setupTable(agent)
    await agent.dispatch(createDispatch(chat('CASE:code'), { scope: 'agent' }))
    await agent.dispatch(createDispatch(chat('CASE:lambda'), { scope: 'agent' }))
    await agent.dispatch(createDispatch(createEvent({ type: 'timer', source: 'test', data: {} as never }), { scope: 'system', lambda: 'lib/timer.ts:onTimer' }))
    await agent.dispatch(createDispatch(createEvent({ type: 'timer', source: 'test', data: {} as never }), { scope: 'system', lambda: 'lib/timer.ts:onTimer', warm: true }))
    expect(ids).toEqual([
      `execute ${filePath} agent=${filePath}`,
      `execute ${filePath}:fn:lib/outer.ts agent=${filePath}`,
      `execute ${filePath}:fn:lib/inner.ts agent=${filePath}`,
      `isolated ${filePath}:lambda:lib/timer.ts agent=${filePath}`,
      // executeIsolated's own per-run suffix, inside the service.
      expect.stringMatching(new RegExp(`^execute ${filePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:lambda:lib/timer.ts:[0-9a-f-]{36} agent=`)),
      `execute ${filePath}:lambda:lib/timer.ts agent=${filePath}`,
    ])
  }, 60_000)

  it('a tap whose lambda writes through sys_lambda: the inner event comes back, and a when clause stops it', async () => {
    // docs/guides/umbilical.md, Loop protection: an event from a lambda the
    // tap's lambda calls carries that lambda's source, so exclude_own_origin
    // does not match it; the tap filters it with `when`.
    const { filePath, id } = seed('bus-tap', {
      umbilical_taps: [{
        name: 'echo', lambda: 'lib/tap.ts:onWrite',
        filter: { event_types: ['db.write'], when: "event.source !== 'lambda:lib/inner.ts:run'", allow_wildcard: false },
        exclude_own_origin: true, max_rate_per_sec: 2,
      }],
    })
    const { agent, workspace } = await build(filePath)
    workspace.executeSQL('CREATE TABLE IF NOT EXISTS local_t (v INTEGER)')
    const events = record(id)
    await agent.dispatch(createDispatch(chat('CASE:dbexec'), { scope: 'agent' }))
    const tapDone = () => events.some(e => e.event_type === 'lambda.completed' && e.source === 'lambda:lib/tap.ts:onWrite')
    for (let i = 0; i < 100 && !tapDone(); i++) await new Promise(r => setTimeout(r, 50))
    expect(tapDone()).toBe(true)
    // A second dispatch would start as soon as the inner write is enqueued.
    await new Promise(r => setTimeout(r, 300))
    const inner = events.filter(e => e.event_type === 'db.write' && e.source === 'lambda:lib/inner.ts:run')
    expect(inner).toHaveLength(1)
    expect(inner[0].agent_id).toBe(id)
    expect(events.filter(e => e.event_type === 'lambda.started' && e.source === 'lambda:lib/tap.ts:onWrite')).toHaveLength(1)
  }, 30_000)
})
