/**
 * A function the owner bound to an event (a message filter, a trigger, a tap,
 * a WebSocket handler) is not part of the tool call that caused the event: it
 * does not stop with that call and does not act for the app that made it.
 */
import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { SystemScopeHandler } from '../../../src/main/runtime/system-scope-handler'
import { TapManager } from '../../../src/main/runtime/tap-manager'
import { clearAllUmbilicalBuses, ensureUmbilicalBus } from '../../../src/main/runtime/umbilical-bus'
import { AgentNetworks } from '../../../src/main/services/agent-network'
import { executeMiddlewareChain } from '../../../src/main/services/middleware-executor'
import { WsConnectionManager } from '../../../src/main/services/ws-connection-manager'
import { currentCallingApp, currentToolSignal, withCallingApp } from '../../../src/main/tools/tool-registry'
import { createDispatch, createEvent } from '../../../src/shared/types/adf-event.types'

afterEach(() => clearAllUmbilicalBuses())

function setup() {
  const seen: unknown[] = []
  const execute = vi.fn(async () => { seen.push({ app: currentCallingApp(), signal: currentToolSignal() }); return { stdout: '' } })
  const sandbox = { execute, executeIsolated: execute } as never
  const workspace = {
    readFile: () => 'export async function main() {}',
    insertLog: () => {},
    getAgentConfig: () => ({ id: 'agent-1', limits: {} }),
    isFileAuthorized: () => true,
  } as never
  const handler = { handleCall: async () => ({}), setAuthorizationContext: () => {}, getAuthorizationContext: () => true, getEnabledToolNames: () => [], getHilToolNames: () => [] } as never
  return { seen, sandbox, workspace, handler }
}
type Setup = ReturnType<typeof setup>

const cases: Array<[string, (s: Setup) => Promise<() => unknown>]> = [
  ['a message filter', async ({ workspace, sandbox, handler }) =>
    () => executeMiddlewareChain([{ lambda: 'lib/a.ts:main' }], { point: 'outbox', data: {}, meta: {} }, z.any(), workspace, sandbox, handler, 'agent-1')],
  ['a trigger', async ({ workspace, sandbox, handler }) => {
    const scope = new SystemScopeHandler(workspace, sandbox, handler, 'agent-1')
    const event = createEvent({ type: 'chat', source: 'user', data: { message: { seq: 1, role: 'user', content_json: [], created_at: 1 } } })
    return () => scope.execute({ ...createDispatch(event, { scope: 'system' }), lambda: 'lib/a.ts:main' })
  }],
  ['a tap', async ({ workspace, sandbox, handler }) => {
    const bus = ensureUmbilicalBus('agent-1')
    await new TapManager('agent-1', workspace, bus, sandbox, handler).register([
      { name: 'orders', lambda: 'lib/a.ts:main', filter: { event_types: ['db.write'], allow_wildcard: false }, exclude_own_origin: true, max_rate_per_sec: 100 },
    ])
    return () => bus.publish({ event_type: 'db.write', timestamp: 1, source: 'agent:t', payload: {} })
  }],
  ['a WebSocket handler', async ({ workspace, sandbox, handler }) => {
    const manager = new WsConnectionManager({ getWorkspace: () => workspace, getCodeSandbox: () => sandbox, getAdfCallHandler: () => handler, getToolConfig: () => ({ enabledTools: [], hilTools: [] }) } as never, new AgentNetworks())
    const connection = { id: 'c1', agentId: 'agent-1', agentFilePath: 'agent-1.adf', lambdaRef: 'lib/a.ts:main', direction: 'outbound' }
    return () => (manager as unknown as { dispatchToLambda(c: unknown, e: unknown): Promise<void> }).dispatchToLambda(connection, { type: 'message', connection_id: 'c1', timestamp: 1, data: 'x' })
  }],
]

it.each(cases)('%s runs outside the call of the app that caused it', async (_name, prepare) => {
  const it = setup()
  const run = await prepare(it)
  await withCallingApp('claude-code', AbortSignal.abort(), run)
  await vi.waitFor(() => expect(it.seen).toEqual([{ app: undefined, signal: undefined }]), 5_000)
})
