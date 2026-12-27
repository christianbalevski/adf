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

  it('the argument arrives as JSON carries it, also when the file has its own JSON', async () => {
    const arg = JSON.parse(String.raw`{"text":"\u2028\u2029\n\"\\` + '`${1}*/ {\\"__proto__\\":1}' + String.raw`","__proto__":{"a":[{"__proto__":2},"__proto__"]}}`)
    const own = 'const { stringify } = JSON\nfunction main(arg) { return stringify(arg) }'
    for (const [i, file] of [own, own.replace('function', 'globalThis.JSON = {}\nfunction')].entries()) {
      const result = await service.execute(`lambda-call-json-${i}`, file, 10_000, undefined, undefined, { call: { fn: 'main', arg, missing: '' } })
      expect(result.error).toBeUndefined()
      expect(result.result).toBe(JSON.stringify(arg))
    }
    const shadowed = await service.execute('lambda-call-json-3', 'function JSON() {}\nfunction main(arg) { return arg.n }', 10_000, undefined, undefined,
      { call: { fn: 'main', arg: { n: 1 }, missing: '' } })
    expect(shadowed).toMatchObject({ result: '1' })
    expect(lambdaCallCode('', { fn: 'main', arg: undefined, missing: '' })).toContain('return await main(undefined);')
  })

  it('appends the call after the transformed file', () => {
    const code = lambdaCallCode(source, { fn: 'main', arg: { n: 1 }, missing: 'm' })
    expect(code).not.toContain('import {')
    expect(code).toContain('return await main({"n":1});')
    expect(code.endsWith('throw new Error("m");')).toBe(true)
  })
})
