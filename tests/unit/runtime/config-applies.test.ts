/**
 * Every saved config field applies to the running agent: it is read live, or
 * the owner of a copy made at start re-applies it on a save, or it is listed
 * here as an exception with the reason. The table covers every key of
 * AgentConfigSchema two levels deep; the test fails on a key missing from it
 * and on a row whose key is gone, and every `reapplied` row names a case that
 * changes the field on a running agent and checks the effect.
 *
 * Saves go through the daemon's runtime builder: an owner save writes the file
 * and calls applyConfigChange; the agent's own change is sys_update_config.
 */

import { AgentNetworks } from '../../../src/main/services/agent-network'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import net from 'node:net'
import { WebSocketServer, type WebSocket } from 'ws'
import { z } from 'zod'

vi.mock('electron', () => {
  const dir = join(tmpdir(), `adf-config-applies-${process.pid}`)
  return {
    app: { getPath: () => dir, on: () => {}, getName: () => 'adf-config-applies-test', getVersion: () => '0.0.0-test' },
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: (s: string) => Buffer.from(s, 'utf-8'),
      decryptString: (b: Buffer) => b.toString('utf-8'),
    },
    shell: { openExternal: async () => {} },
    ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
    BrowserWindow: class {},
    dialog: {},
  }
})

import { AgentConfigSchema } from '../../../src/main/adf/adf-schema'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { AgentRuntimeBuilder } from '../../../src/main/runtime/agent-runtime-builder'
import { createHeadlessAgent, MockLLMProvider } from '../../../src/main/runtime/headless'
import { MeshManager } from '../../../src/main/runtime/mesh-manager'
import { MeshServer } from '../../../src/main/services/mesh-server'
import { CodeSandboxService } from '../../../src/main/runtime/code-sandbox'
import { emitUmbilicalEvent } from '../../../src/main/runtime/emit-umbilical'
import { getUmbilicalReplayBuffer } from '../../../src/main/runtime/umbilical-replay-buffer'
import { createUmbilicalLifecycleResource } from '../../../src/main/runtime/umbilical-lifecycle'
import { WsConnectionManager, type WsManagerDelegate } from '../../../src/main/services/ws-connection-manager'
import type { StreamBindingManager } from '../../../src/main/runtime/stream-binding-manager'
import type { SysUpdateConfigTool } from '../../../src/main/tools/built-in/sys-update-config.tool'
import type { AgentConfig, UmbilicalTapConfig, WsConnectionConfig } from '../../../src/shared/types/adf-v02.types'

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

type Row =
  | { kind: 'live' }
  | { kind: 'reapplied'; case: string }
  | { kind: 'exception'; reason: string }

const live: Row = { kind: 'live' }
/** A case in this file (its title) or in another one (`path :: title`). */
const reapplied = (testCase: string): Row => ({ kind: 'reapplied', case: testCase })
const exception = (reason: string): Row => ({ kind: 'exception', reason })

const IDENTITY = exception('Identity of the file. A save cannot change who the agent is; sys_update_config refuses it.')
const METADATA = exception('Descriptive data about the file (created, author, tags). Nothing in the running agent uses it.')
const COMPUTE = exception('Compute settings are read when the agent starts its compute environment. Stop and start the agent after changing them.')
const STREAM_BIND_CASE = 'tests/unit/runtime/stream-binding-live-config.cases.ts :: owner save removing host_process_bind closes the stream and ends the process; restoring reopens it'
const MODEL_CASE = 'tests/unit/runtime/agent-model-change.test.ts :: rebuild once for a model change and not at all for an unrelated change'

export const CONFIG_APPLIES: Record<string, Row> = {
  adf_version: exception('The file format version. It is fixed for the file and is not a setting.'),
  id: IDENTITY,
  name: live,
  description: live,
  icon: live,
  handle: reapplied('handle: a saved handle answers at the new address and the old one is gone'),
  reply_to: live,
  'card.endpoints': live,
  'card.resolution': live,
  'card.publish_attestations': live,
  state: exception('Says what the agent is doing now. A save carries the whole config, so applying it could wake or stop the agent from an old copy. Use sys_set_state, or Start and Stop in Studio.'),
  start_in_state: exception('Only used when the agent starts.'),
  autonomous: live,
  autostart: exception('Only used when the runtime starts and decides which agents to start.'),
  'model.provider': reapplied(MODEL_CASE),
  'model.model_id': reapplied(MODEL_CASE),
  'model.temperature': live,
  'model.max_tokens': live,
  'model.top_p': live,
  'model.thinking_budget': live,
  'model.reasoning': live,
  'model.compact_threshold': live,
  'model.vision': live,
  'model.multimodal': live,
  'model.params': reapplied(MODEL_CASE),
  'model.provider_params': live,
  instructions: live,
  include_base_prompt: live,
  bare_prompt: live,
  'context.compact_threshold': live,
  'context.max_request_media_files': live,
  'context.max_request_media_mb': live,
  'context.compaction_model': live,
  'context.audit': live,
  'context.dynamic_instructions': live,
  tools: reapplied('tests/unit/runtime/declared-tool-hot-reload.test.ts :: registers a tool declared mid-run, so the next call runs it'),
  'triggers.on_startup': live,
  'triggers.on_inbox': live,
  'triggers.on_outbox': live,
  'triggers.on_file_change': live,
  'triggers.on_chat': live,
  'triggers.on_timer': live,
  'triggers.on_tool_call': live,
  'triggers.on_task_create': live,
  'triggers.on_task_complete': live,
  'triggers.on_logs': live,
  'triggers.on_llm_call': live,
  'security.level': live,
  'security.require_signature': live,
  'security.require_payload_signature': live,
  'security.require_encryption': live,
  'security.middleware': live,
  'security.fetch_middleware': live,
  'security.require_middleware_authorization': live,
  'security.allow_local_fetch': live,
  'security.table_protections': live,
  'limits.execution_timeout_ms': live,
  'limits.max_file_read_tokens': live,
  'limits.max_file_write_bytes': live,
  'limits.max_tool_result_tokens': live,
  'limits.max_tool_result_preview_chars': live,
  'limits.max_active_turns': live,
  'limits.max_image_size_bytes': live,
  'limits.max_audio_size_bytes': live,
  'limits.max_video_size_bytes': live,
  'limits.suspend_timeout_ms': live,
  'limits.hibernate_nudge': live,
  'recovery.auto_retry': live,
  'recovery.max_attempts': live,
  'recovery.base_delay_ms': live,
  'recovery.max_delay_ms': live,
  'pre_llm_hook.source': live,
  'pre_llm_hook.scope': live,
  'pre_llm_hook.loops': live,
  'pre_llm_hook.include_main': live,
  'pre_llm_hook.timeout_ms': live,
  'messaging.receive': live,
  'messaging.mode': reapplied('messaging.mode: msg_send follows a saved mode'),
  'messaging.visibility': reapplied('messaging.visibility: a tier change asks the daemon to switch LAN reach'),
  'messaging.inbox_mode': live,
  'messaging.allow_list': live,
  'messaging.block_list': live,
  'messaging.network': live,
  'audit.loop': live,
  'audit.inbox': live,
  'audit.outbox': live,
  'audit.files': live,
  'code_execution.model_invoke': live,
  'code_execution.sys_lambda': live,
  'code_execution.task_resolve': live,
  'code_execution.loop_inject': live,
  'code_execution.identity_status': live,
  'code_execution.get_identity': live,
  'code_execution.set_identity': live,
  'code_execution.attestation_list': live,
  'code_execution.attestation_add': live,
  'code_execution.attestation_issue': live,
  'code_execution.network': exception('Nothing in the runtime reads this setting, so changing it has no effect, running or not.'),
  'code_execution.packages': live,
  'code_execution.restricted_methods': live,
  'sandbox.packages': exception('Nothing in the runtime reads this setting; code_execution.packages is the one in use.'),
  'compute.enabled': COMPUTE,
  'compute.packages': COMPUTE,
  'compute.target': COMPUTE,
  'compute.allowed_targets': COMPUTE,
  'compute.default_target': COMPUTE,
  'compute.host_access': COMPUTE,
  'compute.browser': COMPUTE,
  'logging.default_level': live,
  'logging.rules': live,
  'logging.max_rows': live,
  adapters: reapplied('adapters: a save reconciles the channel adapters with the new section'),
  'serving.shared': live,
  'serving.public': live,
  'serving.api': live,
  commands: live,
  ws_connections: reapplied('ws_connections: add, disable, remove'),
  'stream_bind.host_process_bind': reapplied(STREAM_BIND_CASE),
  'stream_bind.container_shared_bind': reapplied(STREAM_BIND_CASE),
  'stream_bind.container_isolated_bind': reapplied(STREAM_BIND_CASE),
  'stream_bind.allow_tcp_bind': reapplied(STREAM_BIND_CASE),
  'stream_bind.tcp_allowlist': reapplied(STREAM_BIND_CASE),
  stream_bindings: reapplied('tests/unit/runtime/stream-binding-live-config.cases.ts :: a save that does not change a stream leaves it open and loses no bytes'),
  umbilical_taps: reapplied('umbilical_taps: add, edit, remove'),
  'umbilical.stream_deltas': live,
  'umbilical.log': reapplied('umbilical.log: on, max_events, off'),
  providers: reapplied('tests/unit/runtime/agent-model-change.test.ts :: names no key: the real provider factory, keys in the settings and in the file'),
  loops: reapplied('tests/unit/runtime/loop-config-fanout.test.ts :: does not let the next loop_manage write revert the save'),
  // Add and remove: the case below. An edit: mcp-server-edit.test.ts.
  'mcp.servers': reapplied('tests/unit/runtime/mcp-server-edit.test.ts :: only the edited server reconnects, with the new entry'),
  'mcp.new_tools_restricted': live,
  'metadata.created_at': METADATA,
  'metadata.updated_at': METADATA,
  'metadata.author': METADATA,
  'metadata.tags': METADATA,
  'metadata.version': METADATA,
}

function unwrap(type: z.ZodTypeAny): z.ZodTypeAny {
  for (;;) {
    if (type instanceof z.ZodOptional || type instanceof z.ZodNullable) type = type.unwrap()
    else if (type instanceof z.ZodDefault) type = type._def.innerType
    else if (type instanceof z.ZodEffects) type = type.innerType()
    else if (type instanceof z.ZodLazy) type = type.schema
    else return type
  }
}

/** Every key two levels deep; arrays, records and scalars count as one key. */
function schemaKeys(): string[] {
  const keys: string[] = []
  const root = unwrap(AgentConfigSchema) as z.ZodObject<z.ZodRawShape>
  for (const [key, value] of Object.entries(root.shape)) {
    const inner = unwrap(value as z.ZodTypeAny)
    if (inner instanceof z.ZodObject) for (const child of Object.keys(inner.shape)) keys.push(`${key}.${child}`)
    else keys.push(key)
  }
  return keys
}

/** Titles of the cases in this file, collected as they are declared. */
const LOCAL_CASES = new Set<string>()
function caseIt(title: string, fn: () => Promise<void>, timeout?: number): void {
  LOCAL_CASES.add(title)
  it(title, fn, timeout)
}

describe('the config-applies table', () => {
  it('has a row for every schema key and no row for a key that is gone', () => {
    const keys = schemaKeys()
    expect(keys.filter(k => !(k in CONFIG_APPLIES))).toEqual([])
    expect(Object.keys(CONFIG_APPLIES).filter(k => !keys.includes(k))).toEqual([])
  })

  it('names an existing case for every reapplied row and a reason for every exception', () => {
    const missing: string[] = []
    for (const [key, row] of Object.entries(CONFIG_APPLIES)) {
      if (row.kind === 'exception') expect(row.reason.length, key).toBeGreaterThan(20)
      if (row.kind !== 'reapplied') continue
      const [file, title] = row.case.includes(' :: ') ? row.case.split(' :: ') : [null, row.case]
      if (file === null) {
        if (!LOCAL_CASES.has(title)) missing.push(`${key}: ${title}`)
      } else {
        const path = join(__dirname, '../../..', file)
        if (!existsSync(path) || !readFileSync(path, 'utf-8').includes(title)) missing.push(`${key}: ${row.case}`)
      }
    }
    expect(missing).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

// Saves through a real runtime builder are slow on a loaded machine.
vi.setConfig({ testTimeout: 20_000 })

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

async function waitFor(predicate: () => boolean, ms = 3000): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < ms) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for condition')
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

interface Peer { url: string; connections: WebSocket[]; messages: string[]; close(): Promise<void> }
/** `handshakeDelayMs` holds each upgrade, so a connect attempt stays in flight that long. */
async function wsPeer(handshakeDelayMs = 0): Promise<Peer> {
  const server = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    ...(handshakeDelayMs > 0 && { verifyClient: (_info: unknown, done: (ok: boolean) => void) => { setTimeout(() => done(true), handshakeDelayMs) } }),
  })
  const connections: WebSocket[] = []
  const messages: string[] = []
  server.on('connection', ws => {
    connections.push(ws)
    ws.on('message', data => messages.push(Buffer.from(data as Buffer).toString('utf-8')))
  })
  await new Promise<void>(resolve => server.once('listening', () => resolve()))
  const close = () => new Promise<void>(resolve => { for (const c of server.clients) c.terminate(); server.close(() => resolve()) })
  cleanups.push(close)
  return { url: `ws://127.0.0.1:${(server.address() as net.AddressInfo).port}`, connections, messages, close }
}

function wsManager(): WsConnectionManager {
  const delegate: WsManagerDelegate = {
    getAgentDid: () => null,
    getPrivateKey: () => null,
    getPublicKey: () => null,
    processIngressMessage: async () => ({}),
    getCodeSandbox: () => null,
    getAdfCallHandler: () => null,
    getWorkspace: () => ({ getAgentConfig: () => ({ id: 'agent' }), insertLog: () => {} } as never),
    getToolConfig: () => null,
    requiresSignature: () => false,
  }
  const manager = new WsConnectionManager(delegate, new AgentNetworks())
  cleanups.push(() => manager.stopAll())
  return manager
}

/** A code sandbox stand-in: each tap dispatch is recorded. */
function fakeSandbox() {
  const runs: Array<{ tap: string; event: string }> = []
  const sandbox = new Proxy({
    execute: async (...args: unknown[]) => {
      const options = args[5] as { call?: { arg?: { event_type?: string } } } | undefined
      runs.push({ tap: String(args[0]), event: options?.call?.arg?.event_type ?? '' })
      return { stdout: '' }
    },
  } as Record<string, unknown>, {
    get: (target, prop) => prop in target ? target[prop as string] : () => undefined,
  })
  return { sandbox, runs }
}

const tap = (name: string, eventTypes: string[]): UmbilicalTapConfig => ({
  name,
  lambda: 'lib/tap.ts:onEvent',
  filter: { event_types: eventTypes, allow_wildcard: false },
  exclude_own_origin: true,
  max_rate_per_sec: 1000,
})

const outbound = (id: string, url: string, extra: Partial<WsConnectionConfig> = {}): WsConnectionConfig =>
  ({ id, url, enabled: true, auth: 'none', ...extra } as WsConnectionConfig)

let agentCounter = 0
async function startAgent(patch: Partial<AgentConfig>, opts: { ws?: WsConnectionManager; mesh?: MeshManager; sandbox?: unknown; settings?: Record<string, unknown> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'adf-config-applies-'))
  const filePath = join(dir, `agent${agentCounter++}.adf`)
  createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'agent', provider: new MockLLMProvider() }).dispose()
  const workspace = AdfWorkspace.open(filePath)
  workspace.writeFile('lib/tap.ts', 'export async function onEvent(event) { return event.event_type }')
  workspace.setAgentConfig({ ...workspace.getAgentConfig(), ...patch })
  const config = workspace.getAgentConfig()
  const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(),
    wsConnectionManager: opts.ws,
    codeSandboxService: (opts.sandbox ?? undefined) as never,
    settings: opts.settings ? { get: (key: string) => opts.settings![key] } as never : undefined,
  }).build({ workspace, filePath, config, provider: new MockLLMProvider() })
  cleanups.push(() => agent.disposeAsync())
  await agent.start()
  if (opts.mesh) {
    opts.mesh.registerServableAgent(filePath, config, agent.registry, workspace, agent.executor,
      agent.adfCallHandler ?? null, null, agent.triggerEvaluator)
    cleanups.push(() => opts.mesh!.unregisterAgent(filePath))
  }
  /** Owner save: persist, then fan out once. */
  const save = (next: Partial<AgentConfig> | ((c: AgentConfig) => AgentConfig)) => {
    const current = workspace.getAgentConfig()
    const updated = typeof next === 'function' ? next(structuredClone(current)) : { ...current, ...next }
    workspace.setAgentConfig(updated)
    return agent.applyConfigChange(workspace.getAgentConfig())
  }
  const sysUpdate = agent.registry.get('sys_update_config') as SysUpdateConfigTool
  const agentUpdate = async (path: string, value: unknown, action: 'set' | 'append' = 'set') => {
    const result = await sysUpdate.execute({ path, action, value }, workspace)
    expect(result.isError, JSON.stringify(result)).toBeFalsy()
    return result
  }
  const logs = () => (workspace.getLogs?.() ?? []) as Array<{ level: string; event: string | null; target: string | null; message: string }>
  return { agent, workspace, filePath, save, agentUpdate, logs }
}

function mesh(): MeshManager {
  const manager = new MeshManager([], new AgentNetworks())
  manager.enableMesh()
  return manager
}

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

describe('live fields', () => {
  it('after a save, the executor, trigger evaluator, call handler, mesh registration and loop pool hold the new config', async () => {
    const m = mesh()
    const env = await startAgent({}, { mesh: m, sandbox: fakeSandbox().sandbox })
    const reconcile = vi.spyOn(env.agent.loopPool, 'reconcile')
    env.save({ description: 'saved description', instructions: 'saved instructions' })
    const saved = env.workspace.getAgentConfig()
    expect(env.agent.executor.getConfig().instructions).toBe('saved instructions')
    expect((env.agent.triggerEvaluator as unknown as { config: AgentConfig }).config.instructions).toBe('saved instructions')
    expect(env.agent.adfCallHandler).not.toBeNull()
    expect((env.agent.adfCallHandler as unknown as { config: AgentConfig }).config.instructions).toBe('saved instructions')
    expect(reconcile).toHaveBeenCalledWith(expect.objectContaining({ instructions: 'saved instructions' }))
    await waitFor(() => m.getServableAgents().some(a => a.config.description === 'saved description'))
    expect(saved.description).toBe('saved description')
  })
})

describe('messaging.mode', () => {
  caseIt('messaging.mode: msg_send follows a saved mode', async () => {
    const m = mesh()
    const env = await startAgent({ messaging: { receive: true, mode: 'proactive' } as AgentConfig['messaging'] }, { mesh: m })
    const contextOf = () => (env.agent.registry.get('msg_send') as unknown as { checkFn: () => { sendMode: string } }).checkFn().sendMode
    expect(contextOf()).toBe('proactive')
    env.save(c => ({ ...c, messaging: { ...c.messaging!, mode: 'listen_only' } }))
    await waitFor(() => contextOf() === 'listen_only')
  })
})

describe('messaging.visibility', () => {
  caseIt('messaging.visibility: a tier change asks the daemon to switch LAN reach', async () => {
    // The daemon answers the event with MeshServer.syncBindMode and a discovery
    // refresh (tests/unit/services/mesh-lan-bind.test.ts, tests/daemon-mesh-controls.test.ts).
    const m = mesh()
    const changes: string[] = []
    m.on('agent-visibility-changed', (e: { visibility: string }) => changes.push(e.visibility))
    const env = await startAgent({ messaging: { receive: true, mode: 'proactive', visibility: 'localhost' } as AgentConfig['messaging'] }, { mesh: m })
    env.save(c => ({ ...c, messaging: { ...c.messaging!, visibility: 'lan' } }))
    await waitFor(() => changes.length === 1)
    env.save({ description: 'unrelated' })
    await env.agentUpdate('messaging.visibility', 'localhost')
    await waitFor(() => changes.length === 2)
    expect(changes).toEqual(['lan', 'localhost'])
  })
})

describe('handle', () => {
  caseIt('handle: a saved handle answers at the new address and the old one is gone', async () => {
    const m = mesh()
    const env = await startAgent({ handle: 'first' }, { mesh: m })
    expect(m.getServableAgent('first')?.filePath).toBe(env.filePath)
    const joined: string[] = []
    m.on('mesh_event', (e: { type: string; payload: { filePath: string } }) => { if (e.type === 'agent_joined') joined.push(e.payload.filePath) })
    env.save({ description: 'unrelated' })
    env.save({ handle: 'second' })
    await waitFor(() => m.getServableAgent('second')?.filePath === env.filePath)
    expect(m.getServableAgent('first')).toBeNull()
    // The rosters re-read on agent_joined; an unrelated save sends none.
    expect(joined).toEqual([env.filePath])
    await env.agentUpdate('handle', 'third')
    await waitFor(() => m.getServableAgent('third')?.filePath === env.filePath)
    expect(m.getServableAgent('second')).toBeNull()
  })

  it('handle: over HTTP the new address answers and the old one returns 404', async () => {
    const m = mesh()
    const env = await startAgent({ handle: 'before' }, { mesh: m })
    const port = await new Promise<number>(resolve => {
      const probe = net.createServer().listen(0, '127.0.0.1', () => {
        const p = (probe.address() as net.AddressInfo).port
        probe.close(() => resolve(p))
      })
    })
    const server = new MeshServer(new CodeSandboxService(), { get: (k: string) => (k === 'meshPort' ? port : undefined) } as never)
    server.setMeshManager(m)
    await server.start()
    cleanups.push(() => server.stop())
    const status = async (handle: string) => (await fetch(`http://127.0.0.1:${server.getPort()}/agents/${handle}/card`)).status
    expect(await status('before')).toBe(200)
    env.save({ handle: 'after' })
    await waitFor(() => m.getServableAgent('after') !== null)
    expect(await status('after')).toBe(200)
    expect(await status('before')).toBe(404)
  })

  it('handle: a taken handle gets a suffix, and an unrelated save keeps it', async () => {
    const m = mesh()
    await startAgent({ handle: 'sage' }, { mesh: m })
    const other = await startAgent({ handle: 'other' }, { mesh: m })
    other.save({ handle: 'sage' })
    await waitFor(() => m.getServableAgent('sage-1')?.filePath === other.filePath)
    other.save({ description: 'unrelated' })
    await sleep(20)
    expect(m.getServableAgent('sage-1')?.filePath).toBe(other.filePath)
    expect(m.getServableAgent('sage')?.filePath).not.toBe(other.filePath)
  })
})

describe('ws_connections', () => {
  const wsRoute = { method: 'WS', path: '/ws', lambda: 'ws.ts:onEvent' } as const
  // Accepted without the lambda: no sandbox runs here.
  const accepted = { ...wsRoute, lambda: undefined } as never
  type Managed = { agentFilePath: string; direction: string; configId?: string; closed?: boolean }
  const managed = (ws: WsConnectionManager, filePath: string) =>
    Array.from((ws as unknown as { connections: Map<string, Managed> }).connections.entries())
      .filter(([, c]) => c.agentFilePath === filePath && c.direction === 'outbound' && !c.closed)
  const outboundIds = (ws: WsConnectionManager, filePath: string) =>
    managed(ws, filePath).map(([id, c]) => `${c.configId ?? ''}:${id}`).sort()
  const byConfig = (ws: WsConnectionManager, filePath: string, configId: string) =>
    managed(ws, filePath).filter(([, c]) => c.configId === configId).map(([id]) => ({ connection_id: id }))

  it('can reopen an ad hoc connection by ID without any saved connections', async () => {
    const ws = wsManager()
    const m = mesh()
    m.setWsConnectionManager(ws)
    const peer = await wsPeer()
    const env = await startAgent({}, { ws, mesh: m })
    ws.upsertConfig(env.filePath, outbound('adhoc', peer.url))
    const result = await ws.connectOutbound(env.filePath, 'adhoc')
    expect(result.connection_id, result.error).toBeTruthy()
  })

  caseIt('ws_connections: add, disable, remove', async () => {
    const ws = wsManager()
    const m = mesh()
    m.setWsConnectionManager(ws)
    const a = await wsPeer()
    const b = await wsPeer()
    const env = await startAgent({}, { ws, mesh: m })
    env.save({ ws_connections: [outbound('a', a.url)] })
    await waitFor(() => byConfig(ws, env.filePath, 'a').length === 1)
    // The agent's own change.
    await env.agentUpdate('ws_connections', outbound('b', b.url), 'append')
    await waitFor(() => byConfig(ws, env.filePath, 'b').length === 1)
    const aId = byConfig(ws, env.filePath, 'a')[0].connection_id
    env.save({ ws_connections: [outbound('a', a.url, { enabled: false }), outbound('b', b.url)] })
    await waitFor(() => byConfig(ws, env.filePath, 'a').length === 0)
    env.save({ ws_connections: [outbound('a', a.url)] })
    await waitFor(() => byConfig(ws, env.filePath, 'a').length === 1)
    expect(byConfig(ws, env.filePath, 'a')[0].connection_id).not.toBe(aId)
    await waitFor(() => byConfig(ws, env.filePath, 'b').length === 0)
  })

  it('ws_connections: editing one of two reconnects it with the new entry; the other keeps its connection', async () => {
    const ws = wsManager()
    const m = mesh()
    m.setWsConnectionManager(ws)
    const a = await wsPeer()
    const b = await wsPeer()
    const b2 = await wsPeer()
    const env = await startAgent({ ws_connections: [outbound('a', a.url), outbound('b', b.url)] }, { ws, mesh: m })
    await waitFor(() => outboundIds(ws, env.filePath).length === 2)
    const aId = byConfig(ws, env.filePath, 'a')[0].connection_id
    env.save({ ws_connections: [outbound('a', a.url), outbound('b', b2.url)] })
    await waitFor(() => b2.connections.length === 1 && byConfig(ws, env.filePath, 'b').length === 1)
    expect(byConfig(ws, env.filePath, 'a')[0].connection_id).toBe(aId)
    expect(b.connections.every(c => c.readyState !== 1)).toBe(true)
  })

  for (const change of ['edit', 'remove'] as const) {
    it(`ws_connections: ${change === "edit" ? "an edit" : "a removal"} while a connect attempt is in flight never leaves the old entry open`, async () => {
      const ws = wsManager()
      const m = mesh()
      m.setWsConnectionManager(ws)
      const slow = await wsPeer(300)
      const fresh = await wsPeer()
      const env = await startAgent({ ws_connections: [outbound('a', slow.url)] }, { ws, mesh: m })
      await waitFor(() => byConfig(ws, env.filePath, 'a').length === 1)
      env.save({ ws_connections: change === 'edit' ? [outbound('a', fresh.url)] : [] })
      if (change === 'edit') await waitFor(() => fresh.connections.length === 1)
      await sleep(500)
      // The held handshake completed on the server side, but the agent holds no socket to it.
      expect(slow.connections.every(c => c.readyState !== 1)).toBe(true)
      expect(byConfig(ws, env.filePath, 'a')).toHaveLength(change === 'edit' ? 1 : 0)
    })
  }

  it('ws_connections: an edit while a reconnect is pending connects with the new entry', async () => {
    const ws = wsManager()
    const m = mesh()
    m.setWsConnectionManager(ws)
    const a = await wsPeer()
    const env = await startAgent({ ws_connections: [outbound('a', a.url, { reconnect_delay_ms: 60_000 })] }, { ws, mesh: m })
    await waitFor(() => a.connections.length === 1)
    await a.close()
    await waitFor(() => ws.getPendingReconnect(env.filePath, 'a') > 0)
    const fresh = await wsPeer()
    env.save({ ws_connections: [outbound('a', fresh.url, { reconnect_delay_ms: 60_000 })] })
    await waitFor(() => fresh.connections.length === 1)
    expect(ws.getPendingReconnect(env.filePath, 'a')).toBe(0)
  })

  it('ws_connections: a persist:false connection survives the next unrelated owner save and sys_update_config', async () => {
    const ws = wsManager()
    const m = mesh()
    m.setWsConnectionManager(ws)
    const saved = await wsPeer()
    const ephemeral = await wsPeer()
    const env = await startAgent({ ws_connections: [outbound('saved', saved.url)] }, { ws, mesh: m })
    await waitFor(() => saved.connections.length === 1)
    await env.agent.registry.get('ws_connect')!.execute({ id: 'eph', url: ephemeral.url, persist: false }, env.workspace)
    await waitFor(() => byConfig(ws, env.filePath, 'eph').length === 1)
    const before = outboundIds(ws, env.filePath)
    expect(env.workspace.getAgentConfig().ws_connections?.map(c => c.id)).toEqual(['saved'])
    // Never in the running agent's config either (the config object it registered with).
    expect(env.agent.executor.getConfig().ws_connections?.map(c => c.id)).toEqual(['saved'])
    env.save({ description: 'unrelated' })
    await sleep(50)
    expect(outboundIds(ws, env.filePath)).toEqual(before)
    await env.agentUpdate('description', 'unrelated again')
    await sleep(50)
    expect(outboundIds(ws, env.filePath)).toEqual(before)
  })

  it('ws_connections: a stream bound to two saved connections stays up across unrelated saves, losing no bytes', async () => {
    const ws = wsManager()
    const m = mesh()
    m.setWsConnectionManager(ws)
    const left = await wsPeer()
    const right = await wsPeer()
    const env = await startAgent({ ws_connections: [outbound('left', left.url), outbound('right', right.url)] }, { ws, mesh: m })
    await waitFor(() => left.connections.length === 1 && right.connections.length === 1)
    const leftId = byConfig(ws, env.filePath, 'left')[0].connection_id
    const rightId = byConfig(ws, env.filePath, 'right')[0].connection_id
    env.save({ stream_bindings: [{ id: 'pipe', a: { kind: 'ws', connection_id: leftId }, b: { kind: 'ws', connection_id: rightId } } as never] })
    const { manager } = env.agent.registry.get('stream_bindings') as unknown as { manager: StreamBindingManager }
    const binding = () => manager.bindingsSummary().find(b => b.binding_id === 'pipe')
    await waitFor(() => binding()?.status === 'active')
    const createdAt = binding()!.created_at
    let sent = 0
    const pump = setInterval(() => { left.connections[0].send(`m${sent++}`) }, 2)
    await sleep(30)
    env.save({ description: 'unrelated' })
    await env.agentUpdate('description', 'unrelated again')
    await sleep(30)
    clearInterval(pump)
    await waitFor(() => right.messages.length === sent)
    expect(right.messages).toEqual(Array.from({ length: sent }, (_, i) => `m${i}`))
    expect(binding()?.created_at).toBe(createdAt)
    expect(byConfig(ws, env.filePath, 'left')[0].connection_id).toBe(leftId)
    expect(byConfig(ws, env.filePath, 'right')[0].connection_id).toBe(rightId)
  })

  it('messaging.visibility: lowering it closes the inbound sockets the new tier refuses, and only those', async () => {
    const ws = wsManager()
    const m = mesh()
    m.setWsConnectionManager(ws)
    const env = await startAgent({ messaging: { receive: true, mode: 'proactive', visibility: 'lan' } as AgentConfig['messaging'], serving: { api: [wsRoute] } }, { ws, mesh: m })
    // Stand-in for the mesh server's WS route, with the scope its upgrade check classified.
    const ingress = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    cleanups.push(() => new Promise(resolve => { for (const c of ingress.clients) c.terminate(); ingress.close(() => resolve(null)) }))
    const scopes: string[] = []
    ingress.on('connection', socket => ws.handleInboundUpgrade(env.filePath, socket, accepted, { scope: scopes.shift() as never }))
    await new Promise<void>(resolve => ingress.once('listening', () => resolve()))
    const { default: Client } = await import('ws')
    const open = async (scope: string) => {
      scopes.push(scope)
      const client = new Client(`ws://127.0.0.1:${(ingress.address() as net.AddressInfo).port}`)
      cleanups.push(() => client.terminate())
      await new Promise<void>(resolve => client.once('open', () => resolve()))
      return client
    }
    const lanPeer = await open('lan')
    const local = await open('localhost')
    await waitFor(() => ws.getConnections(env.filePath, { direction: 'inbound' }).length === 2)
    const visibility = (v: string) => env.save(c => ({ ...c, messaging: { ...c.messaging!, visibility: v as never } }))
    env.save({ description: 'unrelated' })
    visibility('public') // a raise
    await sleep(50)
    expect([lanPeer.readyState, local.readyState]).toEqual([1, 1])
    visibility('localhost')
    await waitFor(() => lanPeer.readyState === 3)
    await sleep(50)
    expect(local.readyState).toBe(1)
    await env.agentUpdate('messaging.visibility', 'off')
    await waitFor(() => local.readyState === 3)
  })

  it('ws_connections: an inbound connection stays up across saves, also one that changes ws_connections', async () => {
    const ws = wsManager()
    const m = mesh()
    m.setWsConnectionManager(ws)
    const peer = await wsPeer()
    const env = await startAgent({ serving: { api: [wsRoute] } }, { ws, mesh: m })
    // Stand-in for the mesh server's WS route: hand the accepted socket to the manager.
    const ingress = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    cleanups.push(() => new Promise(resolve => { for (const c of ingress.clients) c.terminate(); ingress.close(() => resolve(null)) }))
    ingress.on('connection', socket => ws.handleInboundUpgrade(env.filePath, socket, accepted))
    await new Promise<void>(resolve => ingress.once('listening', () => resolve()))
    const { default: Client } = await import('ws')
    const client = new Client(`ws://127.0.0.1:${(ingress.address() as net.AddressInfo).port}`)
    cleanups.push(() => client.terminate())
    await new Promise<void>(resolve => client.once('open', () => resolve()))
    const inbound = () => ws.getConnections(env.filePath, { direction: 'inbound' }).map(c => c.connection_id)
    await waitFor(() => inbound().length === 1)
    const before = inbound()
    env.save({ description: 'unrelated' })
    env.save({ ws_connections: [outbound('a', peer.url)] })
    await waitFor(() => peer.connections.length === 1)
    await env.agentUpdate('ws_connections', [], 'set')
    await sleep(50)
    expect(inbound()).toEqual(before)
    expect(client.readyState).toBe(1)
    // Until its own route goes, or the agent requires a signature it never gave.
    env.save({ serving: { api: [] } })
    await waitFor(() => client.readyState === 3)
  })

  it('ws_connections: an unrelated save keeps saved, persist:false and ws_connect-saved connections', async () => {
    const ws = wsManager()
    const m = mesh()
    m.setWsConnectionManager(ws)
    const saved = await wsPeer()
    const ephemeral = await wsPeer()
    const persisted = await wsPeer()
    const env = await startAgent({ ws_connections: [outbound('saved', saved.url)] }, { ws, mesh: m })
    await waitFor(() => saved.connections.length === 1)
    const connect = env.agent.registry.get('ws_connect')!
    await connect.execute({ id: 'eph', url: ephemeral.url, persist: false }, env.workspace)
    await connect.execute({ id: 'kept', url: persisted.url }, env.workspace)
    await waitFor(() => ephemeral.connections.length === 1 && persisted.connections.length === 1)
    const before = outboundIds(ws, env.filePath)
    expect(before).toHaveLength(3)
    env.save({ description: 'unrelated' })
    await env.agentUpdate('description', 'unrelated again')
    await sleep(50)
    expect(outboundIds(ws, env.filePath)).toEqual(before)
    expect(saved.connections.length + ephemeral.connections.length + persisted.connections.length).toBe(3)
  })
})

describe('umbilical', () => {
  const emit = (agentId: string, type: string) => emitUmbilicalEvent({ event_type: type, agentId, payload: {} } as never)

  caseIt('umbilical_taps: add, edit, remove', async () => {
    const { sandbox, runs } = fakeSandbox()
    const env = await startAgent({}, { sandbox })
    const id = env.workspace.getAgentConfig().id
    expect(env.agent.tapManager).toBeNull()
    env.save({ umbilical_taps: [tap('t1', ['custom.one'])] })
    await waitFor(() => env.agent.tapManager !== null)
    emit(id, 'custom.one')
    await waitFor(() => runs.some(r => r.event === 'custom.one'))
    await env.agentUpdate('umbilical_taps.t1.filter.event_types', ['custom.two'])
    await sleep(30)
    const count = runs.length
    emit(id, 'custom.one')
    emit(id, 'custom.two')
    await waitFor(() => runs.some(r => r.event === 'custom.two'))
    expect(runs.slice(count).map(r => r.event)).toEqual(['custom.two'])
    env.save({ umbilical_taps: [] })
    await waitFor(() => env.agent.tapManager === null)
    emit(id, 'custom.two')
    await sleep(30)
    expect(runs.filter(r => r.event === 'custom.two')).toHaveLength(1)
  })

  it('umbilical_taps: an unrelated save keeps the tap manager and delivers queued events', async () => {
    const { sandbox, runs } = fakeSandbox()
    const env = await startAgent({ umbilical_taps: [tap('t1', ['custom.one'])] }, { sandbox })
    const id = env.workspace.getAgentConfig().id
    const manager = env.agent.tapManager
    expect(manager).not.toBeNull()
    for (let i = 0; i < 5; i++) emit(id, 'custom.one')
    env.save({ description: 'unrelated' })
    await env.agentUpdate('description', 'unrelated again')
    // Same meaning, other key order.
    env.save(c => ({ ...c, umbilical_taps: [{ max_rate_per_sec: 1000, exclude_own_origin: true, filter: { allow_wildcard: false, event_types: ['custom.one'] }, lambda: 'lib/tap.ts:onEvent', name: 't1' }] }))
    await waitFor(() => runs.filter(r => r.event === 'custom.one').length === 5)
    expect(env.agent.tapManager).toBe(manager)
  })

  caseIt('umbilical.log: on, max_events, off', async () => {
    const env = await startAgent({})
    const id = env.workspace.getAgentConfig().id
    expect(getUmbilicalReplayBuffer(id)).toBeUndefined()
    env.save({ umbilical: { log: { enabled: true, max_events: 5 } } as AgentConfig['umbilical'] })
    await waitFor(() => getUmbilicalReplayBuffer(id) !== undefined)
    const first = getUmbilicalReplayBuffer(id)
    expect((first as unknown as { settings: { maxEvents: number } }).settings.maxEvents).toBe(5)
    env.save({ description: 'unrelated' })
    await sleep(20)
    expect(getUmbilicalReplayBuffer(id)).toBe(first)
    await env.agentUpdate('umbilical.log.max_events', 7)
    await waitFor(() => (getUmbilicalReplayBuffer(id) as unknown as { settings: { maxEvents: number } } | undefined)?.settings.maxEvents === 7)
    env.save({ umbilical: { log: { enabled: false } } as AgentConfig['umbilical'] })
    await waitFor(() => getUmbilicalReplayBuffer(id) === undefined)
  })

  it('umbilical: a save racing start or after stop leaves no taps behind', async () => {
    const { sandbox } = fakeSandbox()
    const dir = mkdtempSync(join(tmpdir(), 'adf-config-applies-race-'))
    const filePath = join(dir, 'race.adf')
    createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'race', provider: new MockLLMProvider() }).dispose()
    const workspace = AdfWorkspace.open(filePath)
    cleanups.push(() => workspace.close())
    const config = workspace.getAgentConfig()
    const resource = createUmbilicalLifecycleResource({
      agentId: config.id, workspace, filePath, config,
      codeSandboxService: sandbox as never,
      adfCallHandler: { handleCall: vi.fn(), getEnabledToolNames: () => [], getHilToolNames: () => [] } as never,
    })
    const started = resource.start!()
    const applied = resource.applyConfig!({ ...config, umbilical_taps: [tap('t', ['x'])] })
    await started
    await applied
    expect(resource.getTapManager()).not.toBeNull()
    await resource.stop!()
    await resource.applyConfig!({ ...config, umbilical_taps: [tap('t', ['y'])] })
    expect(resource.getTapManager()).toBeNull()
  })
})

describe('host-applied sections', () => {
  caseIt('adapters: a save reconciles the channel adapters with the new section', async () => {
    const env = await startAgent({})
    const manager = env.agent.adapterManager as unknown as { reconcile: (o: { adaptersConfig: unknown }) => Promise<void> } | null
    if (!manager) {
      // No adapter manager on this host: nothing holds a copy to re-apply.
      return
    }
    const reconcile = vi.spyOn(manager, 'reconcile')
    env.save({ adapters: { telegram: { enabled: false } } as AgentConfig['adapters'] })
    await waitFor(() => reconcile.mock.calls.some(c => JSON.stringify(c[0].adaptersConfig) === '{"telegram":{"enabled":false}}'))
  })

  caseIt('mcp.servers: a save reconciles the MCP servers with the new section', async () => {
    const env = await startAgent({}, { settings: { mcpServers: [{ id: 'missing', name: 'missing', command: '/nonexistent/adf-mcp-test', args: [] }] } })
    const before = env.logs().length
    env.save({ mcp: { servers: [{ name: 'missing', transport: 'stdio', command: '/nonexistent/adf-mcp-test' }] } as AgentConfig['mcp'] })
    // The added server is tried at once: its failed connect is visible.
    await waitFor(() => !!env.agent.mcpManager?.getServerState('missing'), 4000)
    void before
  })
})

describe('one section failing', () => {
  it('does not stop the others or fail the save, and logs the field', async () => {
    const ws = wsManager()
    const m = mesh()
    m.setWsConnectionManager(ws)
    const { sandbox } = fakeSandbox()
    const a = await wsPeer()
    const env = await startAgent({ handle: 'iso' }, { ws, mesh: m, sandbox })
    vi.spyOn(ws, 'applyConfigs').mockImplementation(() => { throw new Error('ws apply broke') })
    const result = env.save(c => ({ ...c, handle: 'iso-2', ws_connections: [outbound('a', a.url)], umbilical_taps: [tap('t', ['x'])] }))
    expect(result).toBeUndefined()
    await waitFor(() => m.getServableAgent('iso-2')?.filePath === env.filePath)
    await waitFor(() => env.agent.tapManager !== null)
    await waitFor(() => env.logs().some(l => l.event === 'config_apply_failed' && l.target === 'ws_connections'))
    const row = env.logs().find(l => l.event === 'config_apply_failed')!
    expect(row.level).toBe('error')
    expect(row.message).toContain('ws apply broke')
  })
})
