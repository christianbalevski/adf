import { afterEach, expect, it, vi } from 'vitest'
import type { AdfCallHandler } from '../../../src/main/runtime/adf-call-handler'
import { CodeSandboxService, type CodeResult } from '../../../src/main/runtime/code-sandbox'
import type { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { executeMiddlewareChain } from '../../../src/main/services/middleware-executor'

const cleanups: Array<() => void> = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

const REJECTED = { code: 503, reason: 'Middleware stopped before it finished; try again' }

function setup(sandbox: Pick<CodeSandboxService, 'execute'>, code = 'export function check() {}', insertLog = () => {}) {
  const handleCall = vi.fn(async () => ({ result: 'ok' }))
  const workspace = {
    readFile: () => code,
    insertLog,
    getAgentConfig: () => ({ id: 'agent-1', limits: {} }),
    isFileAuthorized: () => true,
  } as unknown as AdfWorkspace
  const handler = { handleCall, setAuthorizationContext: () => {}, getEnabledToolNames: () => ['fs_read'], getHilToolNames: () => [] } as unknown as AdfCallHandler
  const run = () => executeMiddlewareChain(
    [{ lambda: 'lib/a.ts:check' }, { lambda: 'lib/b.ts:check' }], { point: 'inbox', data: 'message', meta: {} },
    workspace, sandbox as CodeSandboxService, handler, 'agent-1')
  return { run, handleCall }
}

it.each<[string, CodeResult, number, typeof REJECTED | undefined]>([
  ['whose sandbox ended rejects, and the next one does not run', { stdout: '', error: 'Sandbox worker terminated', errorCode: 'SANDBOX_TERMINATED' }, 1, REJECTED],
  ['that fails is skipped', { stdout: '', error: 'x is not defined' }, 2, undefined],
])('a middleware %s', async (_name, answer, runs, rejected) => {
  const execute = vi.fn(async () => answer)
  const result = await setup({ execute }).run()
  expect(result.rejected).toEqual(rejected)
  expect(execute).toHaveBeenCalledTimes(runs)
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
