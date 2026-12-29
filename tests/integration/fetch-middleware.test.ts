/** The request that sys_fetch sends is the one its middleware returned. */
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AdfWorkspace } from '../../src/main/adf/adf-workspace'
import type { AdfCallHandler } from '../../src/main/runtime/adf-call-handler'
import { CodeSandboxService } from '../../src/main/runtime/code-sandbox'
import { AgentNetworks } from '../../src/main/services/agent-network'
import { SysFetchTool } from '../../src/main/tools/built-in/sys-fetch.tool'
import type { AgentConfig } from '../../src/shared/types/adf-v02.types'

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

const sandbox = new CodeSandboxService()
const handler = {
  getEnabledToolNames: () => [], getHilToolNames: () => [], setAuthorizationContext: () => {}, handleCall: async () => null,
} as unknown as AdfCallHandler
let received: Array<{ path: string; method: string; headers: IncomingHttpHeaders; body: string }> = []
let server: Server
let origin: string
let workspace: AdfWorkspace

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      received.push({ path: req.url!, method: req.method!, headers: req.headers, body: Buffer.concat(chunks).toString('latin1') })
      res.end('ok')
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  workspace = AdfWorkspace.create(join(mkdtempSync(join(tmpdir(), 'adf-fetch-mw-')), 'agent-1.adf'), { name: 'agent-1' })
  const config = workspace.getAgentConfig()
  workspace.setAgentConfig({ ...config, security: { ...config.security, require_middleware_authorization: false } } as AgentConfig)
})
afterEach(() => { received = [] })
afterAll(() => {
  sandbox.destroyAll()
  workspace.close()
  server.closeAllConnections()
  server.close()
})

/** Sends a POST through middleware with the given bodies, each a function of `data`. */
async function send(bodies: string[], body: string | Uint8Array = 'secret') {
  workspace.writeFile('lib/mw.js', bodies.map((b, i) => `export function check${i}({ data }) { ${b} }`).join('\n'))
  const tool = new SysFetchTool(new AgentNetworks())
  tool.setMiddlewareDeps({
    codeSandboxService: sandbox, adfCallHandler: handler, agentId: 'agent-1',
    getSecurityConfig: () => ({ fetch_middleware: bodies.map((_, i) => ({ lambda: `lib/mw.js:check${i}` })) }),
  })
  const result = await tool.execute({ url: `${origin}/a`, method: 'POST', headers: { 'x-key': 'k' }, body, timeout_ms: 20_000 }, workspace)
  return { result, request: received[0] }
}

it.each([
  ['nothing', ''],
  ['null data', 'return { data: null }'],
  ['the same data', 'return { data }'],
])('middleware that returns %s leaves the request unchanged', async (_name, body) => {
  const { request } = await send([body])
  expect(request).toMatchObject({ path: '/a', method: 'POST', body: 'secret', headers: { 'x-key': 'k' } })
})

it.each([
  ['null', 'data.body = null; return { data }'],
  ['missing', 'const { body, ...rest } = data; return { data: rest }'],
])('a body that is %s in the result is not sent', async (_name, body) => {
  const { result, request } = await send([body])
  expect(result.isError).toBe(false)
  expect(request).toMatchObject({ method: 'POST', body: '', headers: { 'x-key': 'k' } })
})

it.each(['data.headers = null', 'delete data.headers', "delete data.headers['x-key']", "data.headers['x-key'] = null"])('headers that middleware removes are not sent: %s', async (change) => {
  const { request } = await send([`${change}; return { data }`])
  expect(request.body).toBe('secret')
  expect(request.headers).not.toHaveProperty('x-key')
})

it('every changed field is used', async () => {
  const { request } = await send(["return { data: { url: data.url + 'b', method: 'PUT', headers: { 'x-other': 'o' }, body: 'changed' } }"])
  expect(request).toMatchObject({ path: '/ab', method: 'PUT', body: 'changed', headers: { 'x-other': 'o' } })
  expect(request.headers).not.toHaveProperty('x-key')
})

it('numbers in headers, a method in lower case and an unusable timeout are accepted', async () => {
  const { request } = await send(["return { data: { ...data, method: 'put', headers: { 'x-count': 5 }, timeout_ms: 120000 } }"])
  expect(request).toMatchObject({ method: 'PUT', body: 'secret', headers: { 'x-count': '5' } })
})

it('the next middleware gets the fields that the one before it added', async () => {
  const { request } = await send(["return { data: { ...data, tag: 'a' } }", 'data.body = data.tag; return { data }'])
  expect(request.body).toBe('a')
})

const BYTES = Buffer.from([0, 255, 10, 128])
it.each([['a Buffer', BYTES], ['a Uint8Array', new Uint8Array(BYTES)]])('a body of bytes in %s passes through a chain and can be changed', async (_name, body) => {
  expect((await send(['return { data }', 'return { data }'], body)).request.body).toBe(BYTES.toString('latin1'))
  received = []
  const change = 'data.body = Buffer.from(Buffer.from(data.body.data).reverse()); return { data }'
  expect((await send([change], body)).request.body).toBe(Buffer.from(BYTES).reverse().toString('latin1'))
})

it.each([
  ['data that is not an object', 'return { data: false }', 'data: Expected object'],
  ['a list', 'return { data: [] }', 'data: Expected object'],
  ['only some headers', 'return { data: { headers: {} } }', 'data.url: Required; data.method: Required'],
  ['a body that is an object', 'data.body = { a: 1 }; return { data }', 'data.body: Expected a string or a Buffer'],
  ['a body with values that are not bytes', "data.body = { type: 'Buffer', data: [65, 300] }; return { data }", 'data.body: Expected a string or a Buffer'],
  ['a URL that is not one', "data.url = 'b'; return { data }", 'data.url: Invalid url'],
])('middleware that returns %s rejects, and nothing is sent', async (_name, body, detail) => {
  const { result } = await send([body])
  expect(result).toMatchObject({ isError: true, content: JSON.stringify({ error: 'Middleware failed' }) })
  expect(received).toEqual([])
  expect(workspace.getLogs(5).find((l) => l.origin === 'middleware')?.message).toContain(detail)
})
