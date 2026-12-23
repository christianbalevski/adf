import { describe, it, expect, afterAll } from 'vitest'
import { CodeSandboxService } from '../../../src/main/runtime/code-sandbox'
import { shutdownSandboxHosts } from '../../../src/main/runtime/sandbox-host'
import { lambdaCallCode } from '../../../src/main/runtime/code-transform'

const service = new CodeSandboxService()
afterAll(async () => {
  service.destroyAll()
  await shutdownSandboxHosts()
})

const source = 'import { basename } from "path"\nexport function main(arg) { return basename(arg.path) + ":" + arg.text }'

describe('ExecuteOptions.call', () => {
  it('transforms the file, not the argument', async () => {
    // Module syntax in the argument is data: the transform never sees it.
    const text = 'import x from "y"; export const z = 1'
    const result = await service.execute('lambda-call-1', source, 10_000, undefined, undefined, {
      call: { fn: 'main', arg: { path: 'lib/a.ts', text }, missing: 'no main' },
    })
    expect(result.error).toBeUndefined()
    expect(result.result).toBe(`a.ts:${text}`)
  })

  it('throws the caller\'s message when the file has no such function', async () => {
    const result = await service.execute('lambda-call-2', source, 10_000, undefined, undefined, {
      call: { fn: 'other', arg: {}, missing: 'Function "other" not found in "lib/a.ts".' },
    })
    expect(result.error).toBe('Function "other" not found in "lib/a.ts".')
  })

  it('never writes a function name that is not an identifier into the code', async () => {
    const result = await service.execute('lambda-call-3', source, 10_000, undefined, undefined, {
      call: { fn: 'main);globalThis.pwned=1;(main', arg: {}, missing: 'not a function name' },
    })
    expect(result.error).toBe('not a function name')
  })

  it('appends the call after the transformed file', () => {
    const code = lambdaCallCode(source, { fn: 'main', arg: { n: 1 }, missing: 'm' })
    expect(code).not.toContain('import {')
    expect(code).toContain('return await main({"n":1});')
    expect(code.endsWith('throw new Error("m");')).toBe(true)
  })
})
