/** Middleware that gives no usable answer rejects; only middleware that is not authorized is skipped. */
import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { AdfCallHandler } from '../../../src/main/runtime/adf-call-handler'
import { CodeSandboxService, type CodeResult } from '../../../src/main/runtime/code-sandbox'
import type { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { RuntimeGate } from '../../../src/main/runtime/runtime-gate'
import { executeMiddlewareChain } from '../../../src/main/services/middleware-executor'

const cleanups: Array<() => void> = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

const REJECTED = { code: 503, reason: 'Middleware stopped before it finished; try again' }
const FAILED = { code: 500, reason: 'Middleware failed' }
const TOO_LATE = { code: 503, reason: 'Middleware did not finish within its time limit; try again' }

function setup(sandbox: Pick<CodeSandboxService, 'execute'>, code = 'export function check() {}', insertLog: (...entry: unknown[]) => void = () => {}, limits = {}, authorized = true, schema: z.ZodTypeAny = z.string()) {
  const handleCall = vi.fn(async () => ({ result: 'ok' }))
  const workspace = {
    readFile: (path: string) => path === 'lib/missing.ts' ? null : code,
    insertLog,
    getAgentConfig: () => ({ id: 'agent-1', limits }),
    isFileAuthorized: () => authorized,
  } as unknown as AdfWorkspace
  const handler = { handleCall, setAuthorizationContext: () => {}, getEnabledToolNames: () => ['fs_read'], getHilToolNames: () => [] } as unknown as AdfCallHandler
  const run = (refs = [{ lambda: 'lib/a.ts:check' }, { lambda: 'lib/b.ts:check' }]) => executeMiddlewareChain(
    refs, { point: 'inbox', data: 'message', meta: {} }, schema,
    workspace, sandbox as CodeSandboxService, handler, 'agent-1')
  return { run, handleCall, handler }
}

it.each<[string, CodeResult, number, typeof REJECTED | undefined]>([
  ['whose sandbox ended rejects, and the next one does not run', { stdout: '', error: 'Sandbox worker terminated', errorCode: 'SANDBOX_TERMINATED' }, 1, REJECTED],
  ['that exceeds the time limit rejects', { stdout: '', error: 'Execution timed out after 100ms', errorCode: 'TIMEOUT' }, 1, TOO_LATE],
  ['that gets no sandbox within the time limit rejects', { stdout: '', error: 'No sandbox worker available', errorCode: 'SANDBOX_BUSY' }, 1, TOO_LATE],
  ['that fails rejects, without the error text', { stdout: '', error: 'x is not defined' }, 1, FAILED],
  ['that returns nothing passes, and the next one runs', { stdout: '' }, 2, undefined],
])('a middleware %s', async (_name, answer, runs, rejected) => {
  const execute = vi.fn(async () => answer)
  const result = await setup({ execute }).run()
  expect(result.rejected).toEqual(rejected)
  expect(execute).toHaveBeenCalledTimes(runs)
})

it.each(['agent', 'daemon'])('a middleware that fails while its %s is stopping rejects', async (stopping) => {
  const execute = vi.fn(async () => ({ stdout: '', error: 'MCP server "scanner" is not connected', errorCode: 'TOOL_ERROR' }))
  const { run, handler } = setup({ execute })
  if (stopping === 'agent') handler.agentStopping = true
  else {
    const tearingDown = vi.spyOn(RuntimeGate, 'tearingDown', 'get').mockReturnValue(true)
    cleanups.push(() => tearingDown.mockRestore())
  }
  expect((await run()).rejected).toEqual(REJECTED)
  expect(execute).toHaveBeenCalledTimes(1)
})

it.each([
  ['waits', 'await new Promise(() => {})'],
  ['does not yield', 'while (true) {}'],
])('real code that %s past the time limit rejects, and the log has the reason', async (_name, body) => {
  const sandbox = new CodeSandboxService()
  cleanups.push(() => sandbox.destroyAll())
  const insertLog = vi.fn()
  const { run } = setup(sandbox, `export async function check() { ${body} }`, insertLog, { execution_timeout_ms: 300 })
  expect((await run()).rejected).toEqual(TOO_LATE)
  expect(insertLog.mock.calls).toEqual([['error', 'middleware', 'execute', 'lib/a.ts:check',
    expect.stringMatching(/^Rejected: lib\/a\.ts:check gave no answer\. Execution timed out after 300ms/), expect.anything()]])
}, 60_000)

it.each([
  ['throws', 'export function check() { throw new Error("secret") }', 'secret'],
  ['throws an empty error', 'export function check() { throw new Error() }', 'gave no answer. Error'],
  ['has no such function', 'export function other() {}', 'Middleware function check not found in lib/a.ts'],
  ['does not compile', 'export function check( {', 'Transpilation failed'],
  ['returns true', 'export const check = () => true', 'must return an object'],
  ['returns false', 'export const check = () => false', 'must return an object'],
  ['returns a text', 'export const check = () => "blocked"', 'must return an object'],
  ['returns a list', 'export const check = () => []', 'must return an object'],
  ['returns a rejection with data that JSON cannot carry', 'export const check = () => ({ reject: { code: 403, reason: "spam" }, data: 1n })', 'must return an object'],
])('real code that %s rejects, and only the log has the details', async (_name, code, detail) => {
  const sandbox = new CodeSandboxService()
  cleanups.push(() => sandbox.destroyAll())
  const insertLog = vi.fn()
  expect((await setup(sandbox, code, insertLog).run()).rejected).toEqual(FAILED)
  expect(insertLog.mock.calls).toEqual([['error', 'middleware', 'execute', 'lib/a.ts:check', expect.stringContaining(detail), expect.anything()]])
}, 60_000)

it.each(['lib/missing.ts:check', 'lib/a.ts', ':check', '../a.ts:check', 'lib/a.ts:x()'])('the reference %s rejects without running anything', async (lambda) => {
  const execute = vi.fn()
  const { run } = setup({ execute })
  expect((await run([{ lambda }])).rejected).toEqual(FAILED)
  expect(execute).not.toHaveBeenCalled()
})

it.each(['export function check() {}', 'export function check( {'])('middleware that is not authorized is skipped, also when it does not compile: %s', async (code) => {
  const execute = vi.fn()
  const insertLog = vi.fn()
  const { run } = setup({ execute }, code, insertLog, {}, false)
  expect(await run([{ lambda: 'lib/a.ts:check' }])).toEqual({ data: 'message', meta: {} })
  expect(execute).not.toHaveBeenCalled()
  expect(insertLog.mock.calls.map(c => c.slice(0, 3))).toEqual([['warn', 'middleware', 'skipped']])
})

it.each<[string, unknown, typeof FAILED]>([
  ['a code and a reason', { code: 429, reason: 'slow down' }, { code: 429, reason: 'slow down' }],
  ['a code as text', { code: '404', reason: 'gone' }, { code: 404, reason: 'gone' }],
  ['no code', { reason: 'spam' }, { code: 403, reason: 'spam' }],
  ['a code of success', { code: 200, reason: 'spam' }, { code: 403, reason: 'spam' }],
  ['a code that is not one', { code: 'spam' }, { code: 403, reason: 'Rejected by middleware' }],
  ['a reason that is not text', { code: 400, reason: { a: 1 } }, { code: 400, reason: 'Rejected by middleware' }],
  ['nothing in it', {}, { code: 403, reason: 'Rejected by middleware' }],
  ['only a text', 'spam', { code: 403, reason: 'spam' }],
  ['true', true, { code: 403, reason: 'Rejected by middleware' }],
])('a rejection with %s rejects with an error code', async (_name, reject, rejected) => {
  const execute = vi.fn(async () => ({ stdout: '', result: { reject, data: 'changed' } }))
  expect(await setup({ execute }).run()).toEqual({ data: 'message', meta: {}, rejected })
  expect(execute).toHaveBeenCalledTimes(1)
})

it('data that does not fit rejects before the next middleware runs', async () => {
  const execute = vi.fn(async () => ({ stdout: '', result: { data: 7 } }))
  const insertLog = vi.fn()
  expect((await setup({ execute }, undefined, insertLog).run()).rejected).toEqual(FAILED)
  expect(execute).toHaveBeenCalledTimes(1)
  expect(insertLog.mock.calls.map(c => c[4])).toEqual([expect.stringContaining('invalid data (data: Expected string, received number)')])
})

it('the log entry for invalid data does not grow with the data', async () => {
  const execute = vi.fn(async () => ({ stdout: '', result: { data: Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [`field${i}`, 'x'])) } }))
  const insertLog = vi.fn()
  const { run } = setup({ execute }, undefined, insertLog, {}, true, z.record(z.number()))
  expect((await run()).rejected).toEqual(FAILED)
  expect(JSON.stringify(insertLog.mock.calls).length).toBeLessThan(2_000)
})

it('a rejection holds when its log entry cannot be written', async () => {
  const reject = { code: 403, reason: 'spam' }
  const insertLog = vi.fn(() => { throw new Error('disk I/O error') })
  const { run } = setup({ execute: async () => ({ stdout: '', result: { reject } }) }, undefined, insertLog)
  expect((await run()).rejected).toEqual(reject)
})

it('destroying the sandboxes rejects what a middleware is checking, also when the file is closed', async () => {
  const sandbox = new CodeSandboxService()
  cleanups.push(() => sandbox.destroyAll())
  const { run, handleCall } = setup(sandbox, 'export async function check() { await adf.fs_read({ path: "a" }); await new Promise(() => {}) }',
    () => { throw new Error('The database connection is not open') })
  const chain = run()
  await vi.waitFor(() => expect(handleCall).toHaveBeenCalled(), 45_000)
  sandbox.destroyAll()
  expect((await chain).rejected).toEqual(REJECTED)
}, 60_000)
