/**
 * A tap's exclude_own_origin covers events a lambda its lambda calls through
 * sys_lambda sends itself. A WebSocket the called lambda opens keeps the
 * call's async context on its callbacks; the connection's events and its
 * handler lambda carry their own source and reach the tap.
 */
import { afterEach, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { TapManager } from '../../../src/main/runtime/tap-manager'
import { clearAllUmbilicalBuses, ensureUmbilicalBus, type UmbilicalEvent } from '../../../src/main/runtime/umbilical-bus'
import { emitUmbilicalEvent } from '../../../src/main/runtime/emit-umbilical'
import { withCalledLambda } from '../../../src/main/runtime/execution-context'
import { WsConnectionManager } from '../../../src/main/services/ws-connection-manager'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const label = (e: UmbilicalEvent) => `${e.event_type} [${e.source}]`
const cleanups: Array<() => void> = []
afterEach(() => { for (const fn of cleanups.splice(0)) fn(); clearAllUmbilicalBuses() })

it('a WebSocket opened by a lambda the tap called: its events reach the tap, the called lambda\'s own do not', async () => {
  const bus = ensureUmbilicalBus('agent-1')
  const all: string[] = []
  bus.subscribe(e => { all.push(label(e)) })
  const server = new WebSocketServer({ port: 0 })
  await new Promise(r => server.on('listening', r))
  const port = (server.address() as { port: number }).port
  const workspace = {
    readFile: () => 'export async function f() {}', insertLog: () => {},
    getAgentConfig: () => ({ id: 'agent-1', limits: {} }), isFileAuthorized: () => false,
  }
  const handler = { handleCall: vi.fn(), getEnabledToolNames: () => [], getHilToolNames: () => [], getAuthorizationContext: () => false }
  // The connection's handler lambda writes once per event it gets.
  const wsSandbox = { execute: async () => { emitUmbilicalEvent({ event_type: 'db.write', payload: {} }); return { stdout: '' } } }
  const mgr = new WsConnectionManager({
    getAgentDid: () => null, getPrivateKey: () => null, getPublicKey: () => null,
    // The cold path (no handler lambda) emits in the socket's context, i.e. the call's.
    processIngressMessage: async () => { emitUmbilicalEvent({ event_type: 'message.received', payload: {} }); return {} },
    getCodeSandbox: () => wsSandbox, getAdfCallHandler: () => handler, getWorkspace: () => workspace,
    getToolConfig: () => ({ enabledTools: [], hilTools: [] }), requiresSignature: () => false,
  } as never)
  const got: string[] = []
  // The tap's lambda calls lib/callee.ts through sys_lambda, which writes and opens a socket.
  const tapSandbox = {
    execute: async (_id: string, _code: string, _t: number, _a: unknown, _tc: unknown, o: { call: { arg: UmbilicalEvent } }) => {
      const e = o.call.arg
      if (e.event_type !== 'kick') { got.push(label(e)); return { stdout: '' } }
      await withCalledLambda('lambda:lib/callee.ts:run', 'agent-1', async () => {
        emitUmbilicalEvent({ event_type: 'db.write', payload: {} })
        await (mgr as unknown as { connectOutbound: (p: string, c: unknown) => Promise<unknown> })
          .connectOutbound('/a.adf', { id: 'c1', url: `ws://127.0.0.1:${port}`, auth: 'none', auto_reconnect: false, lambda: 'lib/ws.ts:h' })
        await (mgr as unknown as { connectOutbound: (p: string, c: unknown) => Promise<unknown> })
          .connectOutbound('/a.adf', { id: 'c2', url: `ws://127.0.0.1:${port}`, auth: 'none', auto_reconnect: false })
      })
      return { stdout: '' }
    },
  }
  const tap = new TapManager('agent-1', workspace as never, bus, tapSandbox as never, handler as never)
  cleanups.push(() => { tap.dispose(); mgr.stopAll(); server.close() })
  await tap.register([{ name: 't', lambda: 'lib/tap.ts:f', filter: { event_types: ['*'], allow_wildcard: true }, exclude_own_origin: true, max_rate_per_sec: 1000 }])
  bus.publish({ event_type: 'kick', timestamp: 1, source: 'agent:t', agent_id: 'agent-1', payload: {} } as never)
  await sleep(400)
  const clients = [...server.clients]
  // A message on the connection without a handler, after the call has ended.
  clients[1].send(JSON.stringify({ from: 'did:x', payload: { content: 'hi' } }))
  await sleep(300)
  for (const c of clients) c.close()
  await sleep(400)

  const handlerRun = ['lambda.started [lambda:lib/ws.ts:h]', 'db.write [lambda:lib/ws.ts:h]', 'lambda.completed [lambda:lib/ws.ts:h]']
  expect(got).toEqual([
    'ws.opened [system:ws]', ...handlerRun,
    'ws.opened [system:ws]',
    'ws.closed [system:ws]', 'ws.closed [system:ws]', ...handlerRun,
  ])
  // Known limit: an event sent in the socket's own context, with the ambient
  // source (here the cold path's message.received), counts as the called
  // lambda's and is not delivered to this tap.
  expect(all).toContain('message.received [lambda:lib/callee.ts:run]')
  expect(got).not.toContain('message.received [lambda:lib/callee.ts:run]')
  // The called lambda's own write, during the call, reached the bus but not the tap.
  expect(all).toContain('db.write [lambda:lib/callee.ts:run]')
  expect(got).not.toContain('db.write [lambda:lib/callee.ts:run]')
}, 15_000)
