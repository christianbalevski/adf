/**
 * Events produced by sys_code, sys_lambda and system-scope lambdas (and every
 * event emitted inside them) carry the agent's config id and reach that
 * agent's umbilical bus, through the daemon builder. Sandbox ids stay keyed by
 * the host's id (the file path).
 */
import { copyFileSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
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
  fswrite: { name: 'fs_write', input: { mode: 'write', path: 'seed.md', content: 'x' } },
  noop: { name: 'sys_lambda', input: { source: 'lib/noop.ts:run' } },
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
    const out: Record<string, ReturnType<typeof summary>> = {}
    const take = (label: string) => { out[label] = summary(events.splice(0)) }

    await agent.dispatch(createDispatch(chat('CASE:code'), { scope: 'agent' }))
    take('1 sys_code -> db_execute')

    await agent.dispatch(createDispatch(createEvent({ type: 'timer', source: 'test', data: {} as never }), { scope: 'system', lambda: 'lib/timer.ts:onTimer' }))
    take('2 system-scope timer lambda -> db_execute')

    await agent.dispatch(createDispatch(chat('CASE:lambda'), { scope: 'agent' }))
    take('3 sys_lambda -> sys_lambda -> db_execute')

    await agent.loopPool.createLoop({ name: 'side', enabled: true, tools: TOOLS } as never)
    const r1 = agent.loopPool.dispatchToLoop('side', createDispatch(chat('CASE:lambda'), { scope: 'agent' }))
    if (r1.ok) await r1.done
    take('4a inner loop -> sys_lambda -> sys_lambda -> db_execute')
    const r2 = agent.loopPool.dispatchToLoop('side', createDispatch(chat('CASE:dbexec'), { scope: 'agent' }))
    if (r2.ok) await r2.done
    take('4b inner loop -> db_execute')
    const r3 = agent.loopPool.dispatchToLoop('side', createDispatch(chat('CASE:code'), { scope: 'agent' }))
    if (r3.ok) await r3.done
    take('4c inner loop -> sys_code -> db_execute')

    const L = 'lambda.started', C = 'lambda.completed', W = 'db.write'
    const check = (label: string, types: string[], loop: string | undefined, inTurn: boolean) => {
      const got = out[label]
      expect(got.map(e => e.type), label).toEqual(types)
      for (const e of got) {
        expect(e.agent_id, label).toBe(id)
        expect(e.loop, label).toBe(loop)
      }
      const turns = new Set(got.map(e => e.turn_id))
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

})

const tap = (name: string, lambda: string, types: string[], extra: Record<string, unknown> = {}) => ({
  name, lambda, filter: { event_types: types, allow_wildcard: false }, exclude_own_origin: true, max_rate_per_sec: 2, ...extra,
})

/** An agent with `taps`, the table made, and a recorder on its bus. */
async function tapAgent(name: string, taps: unknown[], files: Record<string, string> = {}, tools: string[] = []) {
  const { filePath, id } = seed(name, { umbilical_taps: taps })
  const ws = AdfWorkspace.open(filePath)
  const config = ws.getAgentConfig()
  for (const t of tools) config.tools.push({ name: t, enabled: true, visible: true, restricted: false })
  ws.setAgentConfig(config)
  for (const [path, content] of Object.entries(files)) ws.writeFile(path, content)
  ws.close()
  const { agent, workspace } = await build(filePath)
  workspace.executeSQL('CREATE TABLE IF NOT EXISTS local_t (v INTEGER)')
  const events = record(id)
  const runs = (lambda: string) => events.filter(e => e.event_type === 'lambda.started' && e.source === `lambda:${lambda}`).length
  const settled = (lambda: string, n: number) => events.filter(e => e.event_type === 'lambda.completed' && e.source === `lambda:${lambda}`).length >= n
  return { agent, id, events, runs, settled }
}

async function until(done: () => boolean, ms = 5000): Promise<boolean> {
  for (let t = 0; t < ms && !done(); t += 25) await new Promise(r => setTimeout(r, 25))
  return done()
}
/** Long enough for a re-dispatch: it starts as soon as the event is enqueued. */
const quiet = () => new Promise(r => setTimeout(r, 300))

describe('exclude_own_origin and lambdas the tap calls', () => {
  it('a tap on db.write whose lambda writes through sys_lambda runs once', async () => {
    const t = await tapAgent('tap-db', [tap('echo', 'lib/tap.ts:onWrite', ['db.write'])])
    await t.agent.dispatch(createDispatch(chat('CASE:dbexec'), { scope: 'agent' }))
    expect(await until(() => t.settled('lib/tap.ts:onWrite', 1))).toBe(true)
    await quiet()
    expect(t.runs('lib/tap.ts:onWrite')).toBe(1)
    // The nested write still reaches the bus (stream bindings, other taps).
    const inner = t.events.filter(e => e.event_type === 'db.write' && e.source === 'lambda:lib/inner.ts:run')
    expect(inner.map(e => e.agent_id)).toEqual([t.id])
  }, 30_000)

  it('the same with sys_lambda _async runs once', async () => {
    const t = await tapAgent('tap-async', [tap('atap', 'lib/atap.ts:on', ['db.write'])], {
      'lib/atap.ts': "export async function on() { return await adf.sys_lambda({ source: 'lib/inner.ts:run', _async: true }) }",
    })
    await t.agent.dispatch(createDispatch(chat('CASE:dbexec'), { scope: 'agent' }))
    expect(await until(() => t.events.some(e => e.event_type === 'db.write' && e.source === 'lambda:lib/inner.ts:run'))).toBe(true)
    await quiet()
    expect(t.runs('lib/atap.ts:on')).toBe(1)
  }, 30_000)

  it('a tap on lambda.completed whose lambda calls sys_lambda runs once per outside event', async () => {
    const t = await tapAgent('tap-lc', [tap('lc', 'lib/lc.ts:on', ['lambda.completed'])], {
      'lib/noop.ts': 'export async function run() { return 1 }',
      'lib/lc.ts': "export async function on() { return await adf.sys_lambda({ source: 'lib/noop.ts:run' }) }",
    })
    // One outside lambda.completed: a turn's sys_lambda.
    await t.agent.dispatch(createDispatch(chat('CASE:noop'), { scope: 'agent' }))
    expect(await until(() => t.settled('lib/lc.ts:on', 1))).toBe(true)
    await quiet()
    expect(t.runs('lib/lc.ts:on')).toBe(1)
    // The called lambda's own lambda.completed still reaches the bus.
    expect(t.events.filter(e => e.event_type === 'lambda.completed' && e.source === 'lambda:lib/noop.ts:run')).toHaveLength(2)
  }, 30_000)

  it('L1 calls L2, awaits it, then writes: the tap runs once', async () => {
    const t = await tapAgent('tap-l1l2', [tap('n', 'lib/n.ts:on', ['db.write'])], {
      'lib/n.ts': "export async function on() { return await adf.sys_lambda({ source: 'lib/l1.ts:run' }) }",
      'lib/l1.ts': "export async function run() { await adf.sys_lambda({ source: 'lib/noop.ts:run' }); await adf.db_execute({ sql: 'INSERT INTO local_t (v) VALUES (21)' }); return 1 }",
      'lib/noop.ts': 'export async function run() { return 1 }',
    })
    await t.agent.dispatch(createDispatch(chat('CASE:dbexec'), { scope: 'agent' }))
    expect(await until(() => t.settled('lib/n.ts:on', 1))).toBe(true)
    await quiet()
    expect(t.events.some(e => e.event_type === 'db.write' && e.source === 'lambda:lib/l1.ts:run')).toBe(true)
    expect(t.runs('lib/n.ts:on')).toBe(1)
  }, 30_000)

  it('L1 and L2 called at once, L1 ends first, then L2 writes: the tap runs once', async () => {
    const t = await tapAgent('tap-par', [tap('p', 'lib/p.ts:on', ['db.write'])], {
      'lib/p.ts': "export async function on() { return await Promise.all([adf.sys_lambda({ source: 'lib/fast.ts:run' }), adf.sys_lambda({ source: 'lib/slow.ts:run' })]) }",
      'lib/fast.ts': 'export async function run() { return 1 }',
      'lib/slow.ts': "export async function run() { await new Promise(r => setTimeout(r, 300)); await adf.db_execute({ sql: 'INSERT INTO local_t (v) VALUES (22)' }); return 1 }",
    })
    await t.agent.dispatch(createDispatch(chat('CASE:dbexec'), { scope: 'agent' }))
    expect(await until(() => t.settled('lib/p.ts:on', 1))).toBe(true)
    await quiet()
    const order = t.events.map(e => `${e.event_type} ${e.source}`)
    const fastDone = order.indexOf('lambda.completed lambda:lib/fast.ts:run')
    const slowWrite = order.indexOf('db.write lambda:lib/slow.ts:run')
    expect(fastDone).toBeGreaterThanOrEqual(0)
    expect(slowWrite).toBeGreaterThan(fastDone)
    expect(t.runs('lib/p.ts:on')).toBe(1)
  }, 30_000)

  for (const [label, body] of [
    ['database', "adf.db_execute({ sql: 'INSERT INTO local_t (v) VALUES (31)' })"],
    ['file', "adf.fs_write({ mode: 'write', path: 'later.md', content: String(Date.now()) })"],
  ] as const) {
    it(`a ${label} write the called lambda leaves to run after it returns: the tap runs once`, async () => {
      const t = await tapAgent(`tap-later-${label}`, [tap('lw', 'lib/lw.ts:on', ['db.write', 'file.written'], { max_rate_per_sec: 100 })], {
        'lib/lw.ts': "export async function on() { return await adf.sys_lambda({ source: 'lib/later.ts:run' }) }",
        'lib/later.ts': `export async function run() { setTimeout(() => { ${body} }, 600); return 1 }`,
      })
      await t.agent.dispatch(createDispatch(chat('CASE:dbexec'), { scope: 'agent' }))
      const type = label === 'database' ? 'db.write' : 'file.written'
      const order = () => t.events.map(e => `${e.event_type} ${e.source}`)
      expect(await until(() => order().includes(`${type} lambda:lib/later.ts:run`))).toBe(true)
      await new Promise(r => setTimeout(r, 1000))
      expect(order().indexOf(`${type} lambda:lib/later.ts:run`)).toBeGreaterThan(order().indexOf('lambda.completed lambda:lib/later.ts:run'))
      expect(order().indexOf('lambda.completed lambda:lib/later.ts:run')).toBeGreaterThanOrEqual(0)
      expect(t.runs('lib/lw.ts:on')).toBe(1)
    }, 30_000)
  }

  for (const [label, body] of [
    ['an un-awaited database write', "adf.db_execute({ sql: 'INSERT INTO local_t (v) VALUES (11)' })"],
    ['an un-awaited file write', "adf.fs_write({ mode: 'write', path: 'late.md', content: String(Date.now()) })"],
    ['several un-awaited database writes', "adf.db_execute({ sql: 'INSERT INTO local_t (v) VALUES (12)' }); adf.db_execute({ sql: 'INSERT INTO local_t (v) VALUES (13)' }); adf.db_execute({ sql: 'INSERT INTO local_t (v) VALUES (14)' })"],
  ] as const) {
    it(`a called lambda with ${label} it does not await: the tap runs once`, async () => {
      const t = await tapAgent(`tap-nowait-${label.length}`, [tap('nw', 'lib/nw.ts:on', ['db.write', 'file.written'])], {
        'lib/nw.ts': "export async function on() { return await adf.sys_lambda({ source: 'lib/late.ts:run' }) }",
        'lib/late.ts': `export async function run() { ${body} }`,
      })
      await t.agent.dispatch(createDispatch(chat('CASE:dbexec'), { scope: 'agent' }))
      expect(await until(() => t.settled('lib/nw.ts:on', 1))).toBe(true)
      await new Promise(r => setTimeout(r, 2500))
      expect(t.runs('lib/nw.ts:on')).toBe(1)
    }, 30_000)
  }

  it('the same with a file write runs once', async () => {
    const t = await tapAgent('tap-file', [tap('ftap', 'lib/ftap.ts:on', ['file.written'])], {
      'lib/ftap.ts': "export async function on() { return await adf.sys_lambda({ source: 'lib/fw.ts:run' }) }",
      'lib/fw.ts': "export async function run() { await adf.fs_write({ mode: 'write', path: 'note.md', content: String(Date.now()) }); return 'ok' }",
    })
    await t.agent.dispatch(createDispatch(chat('CASE:fswrite'), { scope: 'agent' }))
    expect(await until(() => t.settled('lib/ftap.ts:on', 1))).toBe(true)
    await quiet()
    expect(t.runs('lib/ftap.ts:on')).toBe(1)
    expect(t.events.some(e => e.event_type === 'file.written' && e.source === 'lambda:lib/fw.ts:run')).toBe(true)
  }, 30_000)

  it('a second tap on db.write still gets the nested write', async () => {
    const t = await tapAgent('tap-two', [
      tap('echo', 'lib/tap.ts:onWrite', ['db.write']),
      tap('watch', 'lib/watch.ts:on', ['db.write'], { max_rate_per_sec: 10 }),
    ], { 'lib/watch.ts': 'export async function on() { return 1 }' })
    await t.agent.dispatch(createDispatch(chat('CASE:dbexec'), { scope: 'agent' }))
    // The kick's write and the nested one.
    expect(await until(() => t.settled('lib/watch.ts:on', 2))).toBe(true)
    await quiet()
    expect(t.runs('lib/watch.ts:on')).toBe(2)
    expect(t.runs('lib/tap.ts:onWrite')).toBe(1)
  }, 30_000)

  it('an inner-loop turn the tap wakes still sends its events to the tap', async () => {
    const t = await tapAgent('tap-wake', [tap('wake', 'lib/wtap.ts:on', ['turn.completed'], {
      filter: { event_types: ['turn.completed'], when: "event.loop === 'side'", allow_wildcard: false },
    })], { 'lib/wtap.ts': "export async function on() { return await adf.loop_send({ to_loop: 'side', content: 'again', wake: true }) }" }, ['loop_send'])
    await t.agent.loopPool.createLoop({ name: 'side', enabled: true, tools: ['db_execute'] } as never)
    const r = t.agent.loopPool.dispatchToLoop('side', createDispatch(chat('hello'), { scope: 'agent' }))
    if (r.ok) await r.done
    // The woken turn's turn.completed sets the tap off again (rate-bounded).
    expect(await until(() => t.runs('lib/wtap.ts:on') >= 2)).toBe(true)
  }, 30_000)

  it('a tap still gets the write of another tap its own write set off', async () => {
    // B's dispatch is enqueued inside A's lambda; it must not count as A's.
    const t = await tapAgent('tap-pair', [
      tap('a', 'lib/ta.ts:on', ['db.write'], { filter: { event_types: ['db.write'], when: "!event.payload.sql.includes('local_a')", allow_wildcard: false } }),
      tap('b', 'lib/tb.ts:on', ['db.write'], { filter: { event_types: ['db.write'], when: "event.payload.sql.includes('local_a')", allow_wildcard: false } }),
    ], {
      'lib/ta.ts': "export async function on() { await adf.db_execute({ sql: 'INSERT INTO local_a (v) VALUES (1)' }); return 1 }",
      'lib/tb.ts': "export async function on() { await adf.db_execute({ sql: 'INSERT INTO local_b (v) VALUES (1)' }); return 1 }",
    })
    t.agent.workspace.executeSQL('CREATE TABLE IF NOT EXISTS local_a (v INTEGER)')
    t.agent.workspace.executeSQL('CREATE TABLE IF NOT EXISTS local_b (v INTEGER)')
    await t.agent.dispatch(createDispatch(chat('CASE:dbexec'), { scope: 'agent' }))
    // Kick -> A -> B -> A again (then the rate limit bounds the pair).
    expect(await until(() => t.runs('lib/ta.ts:on') >= 2)).toBe(true)
  }, 30_000)

  it('exclude_own_origin false still receives the nested write', async () => {
    const t = await tapAgent('tap-open', [tap('echo', 'lib/tap.ts:onWrite', ['db.write'], { exclude_own_origin: false, max_rate_per_sec: 2 })])
    await t.agent.dispatch(createDispatch(chat('CASE:dbexec'), { scope: 'agent' }))
    expect(await until(() => t.runs('lib/tap.ts:onWrite') >= 2)).toBe(true)
  }, 30_000)
})
