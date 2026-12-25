import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { shutdownDbReaders } from '../../../src/main/adf/db-reader'
import { CodeSandboxService } from '../../../src/main/runtime/code-sandbox'
import { DbExecuteTool } from '../../../src/main/tools/built-in/db-execute.tool'
import { ToolRegistry } from '../../../src/main/tools/tool-registry'

/** Code that was told to have timed out may run again: what it had called must not take effect after that. */
describe('a db_execute call of sandbox code', () => {
  const sandbox = new CodeSandboxService()
  const registry = new ToolRegistry()
  registry.register(new DbExecuteTool())
  let dir: string
  let w: AdfWorkspace

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'adf-stopped-calls-'))
    w = AdfWorkspace.create(join(dir, 'agent-1.adf'), { name: 'agent-1' })
    w.executeSQL('CREATE TABLE local_a (n)')
  })
  afterEach(() => {
    w.close()
    rmSync(dir, { recursive: true })
  })
  afterAll(() => {
    sandbox.destroyAll()
    shutdownDbReaders()
  })

  const count = (to: number) => `INSERT INTO local_a WITH RECURSIVE local_r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM local_r WHERE n < ${to}) SELECT max(n) FROM local_r`
  const calls: Array<Promise<unknown>> = []
  const run = (sql: string, timeoutMs: number, signal?: AbortSignal) => sandbox.execute('agent-1', `return await adf.db_execute({ sql: ${JSON.stringify(sql)} })`, timeoutMs, (method, args) => {
    const call = registry.executeTool(method, args, w).then((r) => (r.isError ? { error: r.content } : { result: r.content }))
    calls.push(call)
    return call
  }, undefined, { signal })

  it('is not applied after the code timed out or was stopped', async () => {
    expect((await run(count(10), 5000)).error).toBeUndefined()
    expect((await run(count(8_000_000), 300)).errorCode).toBe('TIMEOUT')
    const stop = new AbortController()
    const stopped = run(count(8_000_000), 5000, stop.signal)
    await vi.waitFor(() => expect(calls).toHaveLength(3))
    stop.abort()
    expect((await stopped).errorCode).toBe('ABORTED')
    expect(await Promise.all(calls.slice(1))).toEqual([{ error: 'SQL error: the statement was stopped' }, { error: 'SQL error: the statement was stopped' }])
    expect(w.querySQL('SELECT n FROM local_a')).toEqual([{ n: 10 }])
  }, 30_000)
})
