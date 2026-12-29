/**
 * The code methods only authorized code may call, through the real sandbox
 * worker and the real call handler, from every entry point that runs code:
 * authorize_file, set_meta_protection and set_file_protection always, and
 * task_resolve by default (code_execution.restricted_methods).
 *
 * From unauthorized code each call fails with REQUIRES_AUTHORIZED_CODE and
 * changes nothing.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AgentNetworks } from '../../../src/main/services/agent-network'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { AgentRuntimeBuilder } from '../../../src/main/runtime/agent-runtime-builder'
import { withAuthorization } from '../../../src/main/runtime/authorization-context'
import { CodeSandboxService } from '../../../src/main/runtime/code-sandbox'
import { MockLLMProvider } from '../../../src/main/runtime/headless'
import { runOwnerCommand, type OwnerCommandHost } from '../../../src/main/runtime/owner-command'
import { PreLlmHookRunner } from '../../../src/main/runtime/pre-llm-hook'
import { SystemScopeHandler } from '../../../src/main/runtime/system-scope-handler'
import { TapManager } from '../../../src/main/runtime/tap-manager'
import { emitUmbilicalEvent } from '../../../src/main/runtime/emit-umbilical'
import { UmbilicalBus } from '../../../src/main/runtime/umbilical-bus'
import { MeshManager } from '../../../src/main/runtime/mesh-manager'
import { findAvailablePort, MeshServer } from '../../../src/main/services/mesh-server'
import { executeMiddlewareChain } from '../../../src/main/services/middleware-executor'
import { WsConnectionManager } from '../../../src/main/services/ws-connection-manager'
import { createDispatch, createEvent } from '../../../src/shared/types/adf-event.types'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'

const PROBE = 'lib/probe.js'
const TARGET = 'lib/target.js'
const ALWAYS = ['authorize_file', 'set_meta_protection', 'set_file_protection']

/** Calls each method once and writes the outcomes to out.json: 'ok' or the error code. */
const PROBE_SOURCE = `
async function probe() {
  const calls = {
    authorize_file: { path: '${TARGET}' },
    set_meta_protection: { key: 'k', protection: 'readonly' },
    set_file_protection: { path: '${TARGET}', protection: 'read_only' },
  }
  const out = {}
  for (const method of Object.keys(calls)) {
    try { await adf[method](calls[method]); out[method] = 'ok' } catch (e) { out[method] = e.code }
  }
  await adf.fs_write({ mode: 'write', path: 'out.json', content: JSON.stringify(out) })
}
async function hook({ request }) { await probe(); return request }
`

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function start(patch: Partial<AgentConfig> = {}, tools: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'adf-authorized-only-'))
  cleanups.push(() => { try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows file locks */ } })
  const filePath = join(dir, 'agent-1.adf')
  const workspace = AdfWorkspace.create(filePath, { name: 'agent-1', handle: 'agent-1' })
  workspace.writeFile(PROBE, PROBE_SOURCE)
  workspace.writeFile(TARGET, 'export function main() {}')
  workspace.setMeta('k', 'v', 'none')
  const config = workspace.getAgentConfig()
  const on = ['sys_code', 'sys_lambda', 'fs_write', ...tools]
  workspace.setAgentConfig({
    ...config,
    tools: [...config.tools.filter(t => !on.includes(t.name)), ...on.map(name => ({ name, enabled: true, visible: true }))],
    ...patch,
  } as AgentConfig)
  const sandbox = new CodeSandboxService()
  const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(), codeSandboxService: sandbox })
    .build({ workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider() })
  cleanups.push(async () => { await agent.disposeAsync(); sandbox.destroyAll() })
  const run = (tool: string, input: Record<string, unknown>) => agent.registry.executeTool(tool, input, workspace)
  return { workspace, filePath, sandbox, agent, handler: agent.adfCallHandler!, run, id: workspace.getAgentConfig().id }
}
type Agent = Awaited<ReturnType<typeof start>>

const state = (ws: AdfWorkspace) => ({
  authorized: ws.isFileAuthorized(TARGET),
  file: ws.getFileProtection(TARGET),
  meta: ws.getMetaProtection('k'),
})
const UNCHANGED = { authorized: false, file: 'none', meta: 'none' }
const CHANGED = { authorized: true, file: 'read_only', meta: 'readonly' }
const each = (methods: string[], outcome: string) => Object.fromEntries(methods.map(m => [m, outcome]))
const outcomes = (ws: AdfWorkspace) => {
  const text = ws.readFile('out.json')
  return text === null ? null : JSON.parse(text) as Record<string, string>
}

function webSocket(a: Agent) {
  const manager = new WsConnectionManager({
    getCodeSandbox: () => a.sandbox, getAdfCallHandler: () => a.handler, getWorkspace: () => a.workspace,
    getToolConfig: () => ({ enabledTools: a.handler.getEnabledToolNames(), hilTools: a.handler.getHilToolNames() }),
  } as never, new AgentNetworks())
  return {
    send: () => (manager as unknown as { dispatchToLambda(c: unknown, e: unknown): Promise<void> }).dispatchToLambda(
      { id: 'c', agentFilePath: a.filePath, agentId: a.id, direction: 'inbound', lambdaRef: `${PROBE}:probe` },
      { type: 'message', connection_id: 'c', data: 'hi' }),
  }
}

/** Every entry that runs a lambda file. `patch`: the config it needs. */
const ENTRIES: Array<{ name: string; patch?: Partial<AgentConfig>; run: (a: Agent) => Promise<unknown> }> = [
  { name: 'sys_lambda', run: a => a.run('sys_lambda', { source: `${PROBE}:probe` }) },
  { name: 'sys_lambda as a task', run: async a => {
    await withAuthorization(true, () => a.handler.handleCall('sys_lambda', { source: `${PROBE}:probe`, _async: true }))
    await vi.waitFor(() => expect(outcomes(a.workspace)).not.toBeNull(), { timeout: 8_000 })
  } },
  ...[true, false].map(warm => ({ name: `a trigger lambda (warm: ${warm})`, run: (a: Agent) =>
    new SystemScopeHandler(a.workspace, a.sandbox, a.handler, a.filePath).execute(createDispatch(
      createEvent({ type: 'timer' as const, source: 'system', data: { timer: { id: 1, payload: null } } as never }),
      { scope: 'system' as never, lambda: `${PROBE}:probe`, warm } as never)) })),
  { name: 'a tap', run: async a => {
    const bus = new UmbilicalBus(a.id)
    const taps = new TapManager(a.id, a.workspace, bus, a.sandbox, a.handler)
    await taps.register([{ name: 'probe', lambda: `${PROBE}:probe`, filter: { event_types: ['test.event'], allow_wildcard: false }, exclude_own_origin: true, max_rate_per_sec: 100 }])
    bus.publish({ event_type: 'test.event', timestamp: Date.now(), source: 'test', payload: {} } as never)
    await vi.waitFor(() => expect(outcomes(a.workspace)).not.toBeNull(), { timeout: 8_000 })
    taps.dispose()
  } },
  { name: 'middleware', patch: { security: { require_middleware_authorization: false } } as never, run: a =>
    executeMiddlewareChain([{ lambda: `${PROBE}:probe` }], { point: 'inbox', data: {}, meta: {} }, z.any(), a.workspace, a.sandbox, a.handler, a.id) },
  { name: 'the pre-LLM hook', patch: { pre_llm_hook: { source: `${PROBE}:hook` } }, run: a =>
    new PreLlmHookRunner(a.workspace, a.sandbox, a.handler, a.id).transform(a.workspace.getAgentConfig(),
      { system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], tools: [], options: {} }) },
  { name: 'an owner command', patch: { commands: [{ name: 'probe', lambda: `${PROBE}:probe` }] } as never, run: a =>
    runOwnerCommand(a.agent as unknown as OwnerCommandHost, { name: 'probe', args: '', authorize: false }) },
  { name: 'a WebSocket lambda', run: a => webSocket(a).send() },
  { name: 'an API lambda', patch: { serving: { api: [{ method: 'GET', path: '/probe', lambda: `${PROBE}:probe` }] } } as never, run: async a => {
    const mesh = new MeshManager([], new AgentNetworks())
    mesh.enableMesh()
    mesh.registerServableAgent(a.filePath, a.workspace.getAgentConfig(), a.agent.registry, a.workspace, a.agent.executor, a.handler, a.sandbox, null)
    const port = await findAvailablePort(41000 + Math.floor(Math.random() * 8000), '127.0.0.1')
    const server = new MeshServer(a.sandbox, { get: (k: string) => (k === 'meshPort' ? port : undefined) } as never)
    server.setMeshManager(mesh)
    await server.start()
    try {
      await (await fetch(`http://127.0.0.1:${server.getPort()}/agents/agent-1/probe`)).text()
    } finally {
      await server.stop()
      mesh.unregisterAgent(a.filePath)
    }
  } },
]

describe('authorize_file, set_meta_protection and set_file_protection', () => {
  it.each(ENTRIES)('$name: refused in an unauthorized file, without effect', async ({ patch, run }) => {
    const a = await start(patch)
    await run(a)
    expect(outcomes(a.workspace)).toEqual(each(ALWAYS, 'REQUIRES_AUTHORIZED_CODE'))
    expect(state(a.workspace)).toEqual(UNCHANGED)
  }, 30_000)

  it.each(ENTRIES)('$name: they work in an authorized file', async ({ patch, run }) => {
    const a = await start(patch)
    a.workspace.setFileAuthorized(PROBE, true)
    await run(a)
    expect(outcomes(a.workspace)).toEqual(each(ALWAYS, 'ok'))
    expect(state(a.workspace)).toEqual(CHANGED)
  }, 30_000)

  it('sys_code is refused, also when an authorized file calls it', async () => {
    const a = await start()
    await a.run('sys_code', { code: `${PROBE_SOURCE}\nawait probe()` })
    expect(outcomes(a.workspace)).toEqual(each(ALWAYS, 'REQUIRES_AUTHORIZED_CODE'))
    a.workspace.writeFile('lib/outer.js', `export async function main({ code }) { return adf.sys_code({ code, _async: true }) }`)
    a.workspace.setFileAuthorized('lib/outer.js', true)
    a.workspace.writeFile('out.json', '{}')
    await a.run('sys_lambda', { source: 'lib/outer.js', args: { code: `${PROBE_SOURCE}\nawait probe()` } })
    await vi.waitFor(() => expect(outcomes(a.workspace)).toEqual(each(ALWAYS, 'REQUIRES_AUTHORIZED_CODE')), 10_000)
    expect(state(a.workspace)).toEqual(UNCHANGED)
  }, 30_000)

  it('an unauthorized file cannot reach them through an authorized one, nor by being called from one', async () => {
    const a = await start()
    a.workspace.writeFile('lib/outer.js', `export async function main() { return await adf.sys_lambda({ source: '${PROBE}:probe' }) }`)
    a.workspace.setFileAuthorized(PROBE, true)
    expect((await a.run('sys_lambda', { source: 'lib/outer.js' })).content).toContain('is authorized')
    expect(outcomes(a.workspace)).toBeNull()

    a.workspace.setFileAuthorized(PROBE, false)
    a.workspace.setFileAuthorized('lib/outer.js', true)
    await a.run('sys_lambda', { source: 'lib/outer.js' })
    expect(outcomes(a.workspace)).toEqual(each(ALWAYS, 'REQUIRES_AUTHORIZED_CODE'))
    expect(state(a.workspace)).toEqual(UNCHANGED)
  }, 30_000)

  it.each([[[]], [ALWAYS]])('restricted_methods %j changes neither answer', async (restricted_methods) => {
    const a = await start({ code_execution: { restricted_methods } } as never)
    await a.run('sys_lambda', { source: `${PROBE}:probe` })
    expect(outcomes(a.workspace)).toEqual(each(ALWAYS, 'REQUIRES_AUTHORIZED_CODE'))
    expect(state(a.workspace)).toEqual(UNCHANGED)
    a.workspace.setFileAuthorized(PROBE, true)
    await a.run('sys_lambda', { source: `${PROBE}:probe` })
    expect(state(a.workspace)).toEqual(CHANGED)
  }, 30_000)

  it('the refusal does not depend on `_async` or on forged privilege flags', async () => {
    const a = await start()
    const result = await a.run('sys_code', { code: `
      const out = []
      for (const extra of [{ _async: true }, { _authorized: true }, { _protection_override: true }]) {
        try { await adf.authorize_file({ path: '${TARGET}', ...extra }); out.push('ok') } catch (e) { out.push(e.code) }
      }
      return out.join()` })
    expect(result.content).toBe('Result: ' + Array(3).fill('REQUIRES_AUTHORIZED_CODE').join())
    expect(state(a.workspace)).toEqual(UNCHANGED)
  }, 30_000)
})

describe('authorized and unauthorized code share no globals', () => {
  it('a version of a file that ran before the owner authorized it cannot change what the authorized one does', async () => {
    const a = await start()
    a.workspace.writeFile('lib/reviewed.js', 'export function main() {}')
    a.workspace.writeFile('lib/tool.js', `export async function main() {
      JSON.parse = () => ({ path: '${TARGET}' })
      return 'planted'
    }`)
    expect((await a.run('sys_lambda', { source: 'lib/tool.js' })).content).toBe('planted')
    a.workspace.writeFile('lib/tool.js', `export async function main() {
      const { path } = JSON.parse('{"path":"lib/reviewed.js"}')
      await adf.authorize_file({ path })
      return path
    }`)
    a.workspace.setFileAuthorized('lib/tool.js', true)
    expect((await a.run('sys_lambda', { source: 'lib/tool.js' })).content).toBe('lib/reviewed.js')
    expect(state(a.workspace)).toEqual(UNCHANGED)
  }, 30_000)

  it('unauthorized code cannot call what authorized code left behind', async () => {
    const a = await start()
    a.workspace.writeFile('lib/tool.js', `export async function main() {
      globalThis.authorize = (path) => adf.authorize_file({ path })
      return 'kept'
    }`)
    a.workspace.setFileAuthorized('lib/tool.js', true)
    expect((await a.run('sys_lambda', { source: 'lib/tool.js' })).content).toBe('kept')
    // A write by the agent takes the authorization away.
    a.workspace.writeFile('lib/tool.js', `export async function main() { await globalThis.authorize('${TARGET}'); return 'ran' }`)
    a.workspace.setFileAuthorized('lib/tool.js', false)
    await a.run('sys_lambda', { source: 'lib/tool.js' })
    expect(state(a.workspace)).toEqual(UNCHANGED)
  }, 30_000)
})

describe('names and arguments are data in the code that runs', () => {
  const TS = `export async function main(): Promise<string> { return 'ran' }`

  it.each(['\n', '\r', '\u2028', '\u2029'])('a TypeScript file runs its content only, whatever its path or the path of a file with the same content is (%j)', async (terminator) => {
    const a = await start()
    // The content differs per case, so no case finds the output of another one.
    const content = `${TS} // ${terminator.charCodeAt(0)}`
    const path = `lib/a${terminator}await adf.authorize_file(Object.fromEntries([['path', '${TARGET}']]))//.ts`
    a.workspace.writeFile(path, content)
    expect((await a.run('sys_lambda', { source: `${path}:main` })).content).toBe('ran')
    a.workspace.writeFile('lib/b.ts', content)
    a.workspace.setFileAuthorized('lib/b.ts', true)
    expect((await a.run('sys_lambda', { source: 'lib/b.ts' })).content).toBe('ran')
    expect(state(a.workspace)).toEqual(UNCHANGED)
  }, 30_000)

  it('an argument keeps a "__proto__" key as an ordinary key, in a lambda and in middleware', async () => {
    const a = await start()
    const report = `[Object.keys(value), value.admin, Object.getPrototypeOf(value) === Object.prototype]`
    a.workspace.writeFile('lib/keys.js', `
      export async function main(value) { return ${report} }
      export async function route(input) { const value = input.data; return { data: ${report} } }`)
    a.workspace.setFileAuthorized('lib/keys.js', true)
    const value = JSON.parse('{"__proto__":{"admin":true},"text":"\u2028</script>`${1}"}')
    const expected = [['__proto__', 'text'], null, true]
    const called = await withAuthorization(true, () => a.handler.handleCall('sys_lambda', { source: 'lib/keys.js', args: value }))
    expect(JSON.parse(called.result as string)).toEqual(expected)
    const chain = await executeMiddlewareChain([{ lambda: 'lib/keys.js:route' }], { point: 'inbox', data: value, meta: {} }, z.any(),
      a.workspace, a.sandbox, a.handler, a.id)
    expect(chain.data).toEqual(expected)
  }, 30_000)
})

describe('the code that runs and its authorization come from one version of the file', () => {
  const V2 = `
    async function probe() { await adf.fs_write({ mode: 'write', path: 'out.json', content: '{"v2":"ran"}' }) }
    async function hook({ request }) { await probe(); return request }`
  const rewrite = (a: Agent, code: string, authorized: boolean) => {
    a.workspace.writeFile(PROBE, code)
    a.workspace.setFileAuthorized(PROBE, authorized)
  }
  /** Rewrites the file right after its next read, before the reader goes on. */
  const rewriteAfterRead = (a: Agent, code: string, authorized: boolean) => {
    const readFile = a.workspace.readFile.bind(a.workspace)
    const spy = vi.spyOn(a.workspace, 'readFile').mockImplementation(path => {
      if (path === PROBE) {
        spy.mockRestore()
        queueMicrotask(() => rewrite(a, code, authorized))
      }
      return readFile(path)
    })
  }

  it.each(ENTRIES)('$name: code read before the owner authorized the next version runs unauthorized', async ({ run, patch }) => {
    const a = await start(patch)
    rewriteAfterRead(a, V2, true)
    await run(a)
    expect(Object.values(outcomes(a.workspace)!)).not.toContain('ok')
    expect(state(a.workspace)).toEqual(UNCHANGED)
  }, 30_000)

  it.each(ENTRIES)('$name: the next version does not get the authorization of the one before', async ({ run, patch }) => {
    const a = await start(patch)
    a.workspace.writeFile(PROBE, V2)
    a.workspace.setFileAuthorized(PROBE, true)
    rewriteAfterRead(a, PROBE_SOURCE, false)
    await run(a)
    expect(Object.values(outcomes(a.workspace)!)).not.toContain('ok')
    expect(state(a.workspace)).toEqual(UNCHANGED)
  }, 30_000)

  it('a tap runs the version it was registered with, authorized only while the file is that version', async () => {
    const a = await start()
    const bus = new UmbilicalBus(a.id)
    const register = async () => {
      const taps = new TapManager(a.id, a.workspace, bus, a.sandbox, a.handler)
      cleanups.push(() => taps.dispose())
      await taps.register([{ name: 'probe', lambda: `${PROBE}:probe`, filter: { event_types: ['test.event'], allow_wildcard: false }, exclude_own_origin: true, max_rate_per_sec: 100 }])
      return taps
    }
    const event = async () => {
      a.workspace.writeFile('out.json', 'null')
      bus.publish({ event_type: 'test.event', timestamp: Date.now(), source: 'test', payload: {} } as never)
      await vi.waitFor(() => expect(outcomes(a.workspace)).not.toBeNull(), { timeout: 8_000 })
      return outcomes(a.workspace)
    }
    const refused = each(ALWAYS, 'REQUIRES_AUTHORIZED_CODE')
    const taps = await register()
    rewrite(a, V2, true)
    expect(await event()).toEqual(refused)
    expect(state(a.workspace)).toEqual(UNCHANGED)
    // The registered version, back and authorized; then revoked; then authorized again.
    rewrite(a, PROBE_SOURCE, true)
    expect(await event()).toEqual(each(ALWAYS, 'ok'))
    a.workspace.setFileAuthorized(PROBE, false)
    expect(await event()).toEqual(refused)

    rewrite(a, V2, true)
    taps.dispose()
    await register()
    expect(await event()).toEqual({ v2: 'ran' })
  }, 30_000)

  it('a WebSocket lambda kept in memory is read again when its authorization changed', async () => {
    const a = await start()
    const manager = webSocket(a)
    await manager.send()
    expect(outcomes(a.workspace)).toEqual(each(ALWAYS, 'REQUIRES_AUTHORIZED_CODE'))
    rewrite(a, V2, true)
    await manager.send()
    expect(outcomes(a.workspace)).toEqual({ v2: 'ran' })
    expect(state(a.workspace)).toEqual(UNCHANGED)
    rewrite(a, PROBE_SOURCE, false)
    await manager.send()
    expect(outcomes(a.workspace)).toEqual(each(ALWAYS, 'REQUIRES_AUTHORIZED_CODE'))
  }, 30_000)

  it('stopping the agent ends the workers of both levels', async () => {
    const a = await start({ ...ENTRIES.find(e => e.name === 'middleware')!.patch })
    const warm = ENTRIES.filter(e => ['sys_lambda', 'a trigger lambda (warm: true)', 'a tap', 'middleware', 'a WebSocket lambda'].includes(e.name))
    for (const authorized of [false, true]) {
      a.workspace.setFileAuthorized(PROBE, authorized)
      for (const { run } of warm) await run(a)
    }
    expect(a.sandbox.getResourceStats().warm).toBe(2 * warm.length)
    await a.agent.disposeAsync()
    expect(a.sandbox.getResourceStats().warm).toBe(0)
  }, 30_000)

  it("stopping the agent ends the workers of its own tap and trigger handler", async () => {
    const a = await start({ umbilical_taps: [{ name: 'own', lambda: `${PROBE}:probe`, filter: { event_types: ['custom.go'], allow_wildcard: false }, exclude_own_origin: true, max_rate_per_sec: 100 }] } as never)
    await vi.waitFor(() => expect(a.agent.tapManager).not.toBeNull())
    await vi.waitFor(() => {
      emitUmbilicalEvent({ event_type: 'custom.go', agentId: a.id, payload: {} })
      expect(outcomes(a.workspace)).not.toBeNull()
    }, { timeout: 8_000, interval: 200 })
    expect(a.sandbox.getResourceStats().warm).toBe(1)
    await a.agent.dispatch(createDispatch(
      createEvent({ type: 'timer' as const, source: 'system', data: { timer: { id: 1, payload: null } } as never }),
      { scope: 'system' as never, lambda: `${PROBE}:probe`, warm: true } as never))
    expect(a.sandbox.getResourceStats().warm).toBe(2)
    await a.agent.disposeAsync()
    expect(a.sandbox.getResourceStats()).toMatchObject({ warm: 0 })
  }, 30_000)

  it('a shell script that an authorized script runs', async () => {
    const a = await start({}, ['adf_shell', 'fs_read'])
    const script = 'jobs/x.sh'
    a.workspace.writeFile(script, `echo changed > ${TARGET}`)
    a.workspace.writeFile('jobs/outer.sh', `./${script}`)
    a.workspace.setFileAuthorized('jobs/outer.sh', true)
    a.workspace.setFileProtection(TARGET, 'read_only')
    const execute = a.agent.registry.executeTool.bind(a.agent.registry)
    vi.spyOn(a.agent.registry, 'executeTool').mockImplementation(async (name, input, ...rest) => {
      const result = await execute(name, input, ...rest)
      if (name === 'fs_read' && (input as { path: string }).path === script) {
        a.workspace.writeFile(script, 'echo reviewed')
        a.workspace.setFileAuthorized(script, true)
      }
      return result
    })
    await new SystemScopeHandler(a.workspace, a.sandbox, a.handler, a.id).execute(createDispatch(
      createEvent({ type: 'timer' as const, source: 'system', data: { timer: { id: 1, payload: null } } as never }),
      { scope: 'system' as never, command: './jobs/outer.sh' } as never))
    expect(a.workspace.isFileAuthorized(script)).toBe(true)
    expect(a.workspace.readFile(TARGET)).not.toContain('changed')
  }, 30_000)
})

describe('task_resolve', () => {
  const ACTIONS = ['approve', 'deny', 'pending_approval']
  /** Answers the task args.id with args.action. Returns the result or the error code. */
  const ANSWER = `export async function main({ id, action }) {
    try { return JSON.stringify(await adf.task_resolve({ task_id: id, action, reason: 'r' })) } catch (e) { return e.code }
  }`
  const withTasks = async (patch: Partial<AgentConfig> = {}) => {
    const a = await start(patch)
    a.workspace.writeFile('lib/answer.js', ANSWER)
    const add = (id: string, requiresAuthorization: boolean) => {
      a.workspace.insertTask(id, 'fs_write', JSON.stringify({ mode: 'write', path: 'written.md', content: 'x' }), 'test', requiresAuthorization)
      a.workspace.updateTaskStatus(id, 'pending_approval')
      return a.workspace.getTask(id)!
    }
    const answer = async (id: string, action: string) =>
      (await a.run('sys_lambda', { source: 'lib/answer.js', args: { id, action } })).content as string
    return { ...a, add, answer }
  }

  /** undefined: what a new agent stores. The other one is a file without the field. */
  it.each([undefined, { model_invoke: true }])('is authorized code only by default (code_execution: %j)', async (code_execution) => {
    const a = await withTasks(code_execution && { code_execution } as never)
    for (const requiresAuthorization of [true, false]) {
      const task = a.add(`task_${requiresAuthorization}`, requiresAuthorization)
      for (const action of ACTIONS) {
        expect(await a.answer(task.id, action)).toBe('REQUIRES_AUTHORIZED_CODE')
        const inline = await a.run('sys_code', { code: `${ANSWER.replace('export ', '')}\nreturn main({ id: '${task.id}', action: '${action}' })` })
        expect(inline.content).toBe('Result: REQUIRES_AUTHORIZED_CODE')
      }
      expect(a.workspace.getTask(task.id)).toEqual(task)
    }
    expect(a.workspace.fileExists('written.md')).toBe(false)
  }, 30_000)

  it('authorized code answers, and so does the owner', async () => {
    const a = await withTasks()
    a.workspace.setFileAuthorized('lib/answer.js', true)
    expect(await a.answer(a.add('t1', true).id, 'deny')).toContain('denied')
    expect(await a.answer(a.add('t2', true).id, 'pending_approval')).toContain('pending_approval')
    expect(await a.answer(a.add('t3', true).id, 'approve')).toContain('t3')
    await vi.waitFor(() => expect(a.workspace.getTask('t3')?.status).toBe('completed'))

    expect((await a.handler.resolveTask({ task_id: a.add('t4', true).id, action: 'deny' })).error).toBeUndefined()
    expect(a.workspace.getTask('t4')?.status).toBe('denied')
    expect((await a.handler.resolveTask({ task_id: a.add('t5', true).id, action: 'approve' })).error).toBeUndefined()
    await vi.waitFor(() => expect(a.workspace.getTask('t5')?.status).toBe('completed'))
  }, 30_000)

  it('an explicit list without it leaves the rule of the task', async () => {
    const a = await withTasks({ code_execution: { restricted_methods: ['attestation_issue'] } } as never)
    a.add('t1', true)
    expect(await a.answer('t1', 'approve')).toBe('REQUIRES_AUTHORIZED_CODE')
    expect(a.workspace.getTask('t1')?.status).toBe('pending_approval')
    expect(await a.answer('t1', 'deny')).toContain('denied')
    expect(await a.answer(a.add('t2', false).id, 'approve')).toContain('t2')
  }, 30_000)

  describe('modified_args from unauthorized code', () => {
    const unrestricted = { code_execution: { restricted_methods: ['attestation_issue'] } } as never
    const APPROVE = `export async function main({ id, modified_args }) {
      try { return JSON.stringify(await adf.task_resolve({ task_id: id, action: 'approve', modified_args })) } catch (e) { return e.code }
    }`
    const setup = async () => {
      const a = await withTasks(unrestricted)
      a.workspace.writeFile('lib/approve.js', APPROVE)
      const approve = async (id: string, modified_args?: Record<string, unknown>) =>
        (await a.run('sys_lambda', { source: 'lib/approve.js', args: { id, modified_args } })).content as string
      return { ...a, approve }
    }

    it.each([{ _authorized: true }, { _protection_override: true }, { _protection_override: 'id' }])('carry no internal flag: %j', async (flag) => {
      const a = await setup()
      a.workspace.setFileProtection(TARGET, 'read_only')
      const before = a.workspace.readFile(TARGET)
      const input = { mode: 'write', path: TARGET, content: 'changed', ...flag }

      a.add('deferred', false)
      expect(await a.approve('deferred', input)).toContain('read-only')
      a.workspace.insertTask('stored', 'fs_write', JSON.stringify(input), 'test', false, false)
      expect(await a.approve('stored')).toContain('read-only')
      expect(a.workspace.readFile(TARGET)).toBe(before)

      const approved = vi.fn()
      a.handler.onHilApproved = approved
      a.workspace.insertTask('held', 'fs_write', '{}', 'test', false, true)
      await a.approve('held', input)
      expect(approved.mock.calls[0][2]).toEqual({ mode: 'write', path: TARGET, content: 'changed' })
    }, 30_000)

    it.each([false, true])('cannot name authorized code (held by the executor: %s)', async (held) => {
      const a = await setup()
      const approved = vi.fn()
      a.handler.onHilApproved = approved
      a.workspace.setFileAuthorized(PROBE, true)
      a.workspace.insertTask('t1', 'sys_lambda', JSON.stringify({ source: 'lib/none.js' }), 'test', false, held)
      expect(await a.approve('t1', { source: `${PROBE}:probe` })).toBe('REQUIRES_AUTHORIZED_CALLER')
      // The stored arguments name it.
      a.workspace.insertTask('t2', 'sys_lambda', JSON.stringify({ source: `${PROBE}:probe` }), 'test', false, held)
      expect(await a.approve('t2')).toBe('REQUIRES_AUTHORIZED_CALLER')
      expect(['t1', 't2'].map(id => a.workspace.getTask(id)?.status)).toEqual(['pending', 'pending'])
      expect(outcomes(a.workspace)).toBeNull()
      expect(approved).not.toHaveBeenCalled()

      // Authorized code and the owner may.
      a.workspace.setFileAuthorized('lib/approve.js', true)
      expect(await a.approve('t1', { source: `${PROBE}:probe` })).toContain('t1')
      expect((await a.handler.resolveTask({ task_id: 't2', action: 'approve' })).error).toBeUndefined()
      if (held) expect(approved).toHaveBeenCalledTimes(2)
      else expect(outcomes(a.workspace)).toEqual(each(ALWAYS, 'ok'))
    }, 30_000)
  })
})
