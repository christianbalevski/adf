import { AgentNetworks } from '../../../src/main/services/agent-network'
import { describe, expect, it } from 'vitest'
import { AdfCallHandler } from '../../../src/main/runtime/adf-call-handler'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'

type Lambda = () => Promise<unknown>

/** A real handler whose sys_lambda tool runs `lambdas[functionName]`. */
function makeHandler(lambdas: Record<string, Lambda>): AdfCallHandler {
  const tool = {
    execute: async ({ source }: { source: string }) => ({
      isError: false,
      content: JSON.stringify(await lambdas[source.split(':')[1]]()),
    }),
  }
  return new AdfCallHandler({ networks: new AgentNetworks(),
    toolRegistry: { get: () => tool } as never,
    workspace: { getFilePath: () => 'agent.adf', readFile: () => 'x', isFileAuthorized: () => false, insertLog: () => {} } as never,
    config: { id: 'agent', name: 'agent', tools: [] } as unknown as AgentConfig,
    provider: {} as never,
  })
}

const call = (handler: AdfCallHandler, fn: string) => handler.handleCall('sys_lambda', { source: `lib/x.js:${fn}` })

function gate(): { opened: Promise<void>; open: () => void } {
  let open!: () => void
  const opened = new Promise<void>((resolve) => { open = resolve })
  return { opened, open }
}

describe('sys_lambda circular guard', () => {
  it('rejects A → B → A', async () => {
    const handler: AdfCallHandler = makeHandler({
      a: () => call(handler, 'b'),
      b: () => call(handler, 'a'),
    })

    expect(await call(handler, 'a')).toEqual({
      result: JSON.stringify({ result: JSON.stringify({
        error: 'Circular sys_lambda detected: lib/x.js:a → lib/x.js:b → lib/x.js:a',
        errorCode: 'CIRCULAR_CALL',
      }) }),
    })
  })

  it('a lambda that finished can be called again while another is still running', async () => {
    const a = gate()
    const b = gate()
    const handler = makeHandler({
      a: async () => { await a.opened; return 'a' },
      b: async () => { await b.opened; return 'b' },
    })

    const firstA = call(handler, 'a')
    const runningB = call(handler, 'b')
    a.open()
    await firstA

    expect(await call(handler, 'a')).toEqual({ result: '"a"' })
    b.open()
    expect(await runningB).toEqual({ result: '"b"' })
  })

  it('two calls of the same lambda can overlap', async () => {
    const a = gate()
    const handler = makeHandler({ a: async () => { await a.opened; return 'a' } })

    const both = Promise.all([call(handler, 'a'), call(handler, 'a')])
    a.open()

    expect(await both).toEqual([{ result: '"a"' }, { result: '"a"' }])
  })

  it('code that a finished lambda left behind can call that lambda', async () => {
    let later: Promise<unknown> | undefined
    const handler: AdfCallHandler = makeHandler({
      a: async () => {
        later ??= new Promise((resolve) => setTimeout(resolve, 20)).then(() => call(handler, 'a'))
        return 'a'
      },
    })

    await call(handler, 'a')

    expect(await later).toEqual({ result: '"a"' })
  })

  it('a lambda still cannot recurse after an overlapping one finished', async () => {
    const a = gate()
    const b = gate()
    let depth = 0
    const handler: AdfCallHandler = makeHandler({
      a: async () => { await a.opened; return 'a' },
      b: async () => {
        if (depth++ > 0) return 'recursed'
        await b.opened
        return (await call(handler, 'b')).errorCode ?? 'recursed'
      },
    })

    const runningA = call(handler, 'a')
    const runningB = call(handler, 'b')
    a.open()
    await runningA
    b.open()

    expect(await runningB).toEqual({ result: '"CIRCULAR_CALL"' })
  })
})
