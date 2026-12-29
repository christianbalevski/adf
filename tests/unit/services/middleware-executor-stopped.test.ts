import { afterEach, expect, it, vi } from 'vitest'
import type { AdfCallHandler } from '../../../src/main/runtime/adf-call-handler'
import { CodeSandboxService, type CodeResult } from '../../../src/main/runtime/code-sandbox'
import type { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { RuntimeGate } from '../../../src/main/runtime/runtime-gate'
import { executeMiddlewareChain } from '../../../src/main/services/middleware-executor'

const cleanups: Array<() => void> = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

const REJECTED = { code: 503, reason: 'Middleware stopped before it finished; try again' }
const TOO_LATE = { code: 503, reason: 'Middleware did not finish within its time limit; try again' }

function setup(sandbox: Pick<CodeSandboxService, 'execute'>, code = 'export function check() {}', insertLog: (...entry: unknown[]) => void = () => {}, limits = {}) {
  const handleCall = vi.fn(async () => ({ result: 'ok' }))
  const workspace = {
    readFile: () => code,
    insertLog,
    getAgentConfig: () => ({ id: 'agent-1', limits }),
    isFileAuthorized: () => true,
  } as unknown as AdfWorkspace
  const handler = { handleCall, setAuthorizationContext: () => {}, getEnabledToolNames: () => ['fs_read'], getHilToolNames: () => [] } as unknown as AdfCallHandler
  const run = () => executeMiddlewareChain(
    [{ lambda: 'lib/a.ts:check' }, { lambda: 'lib/b.ts:check' }], { point: 'inbox', data: 'message', meta: {} },
    workspace, sandbox as CodeSandboxService, handler, 'agent-1')
  return { run, handleCall, handler }
}

it.each<[string, CodeResult, number, typeof REJECTED | undefined]>([
  ['whose sandbox ended rejects, and the next one does not run', { stdout: '', error: 'Sandbox worker terminated', errorCode: 'SANDBOX_TERMINATED' }, 1, REJECTED],
  ['that exceeds the time limit rejects', { stdout: '', error: 'Execution timed out after 100ms', errorCode: 'TIMEOUT' }, 1, TOO_LATE],
  ['that gets no sandbox within the time limit rejects', { stdout: '', error: 'No sandbox worker available', errorCode: 'SANDBOX_BUSY' }, 1, TOO_LATE],
  ['that fails is skipped', { stdout: '', error: 'x is not defined' }, 2, undefined],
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
