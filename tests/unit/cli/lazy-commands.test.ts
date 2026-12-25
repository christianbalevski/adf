import { beforeEach, expect, it, vi } from 'vitest'

/** `adf status` must not pay for the modules of `adf compute` and `adf host-bindings`. */

const loaded = vi.hoisted((): string[] => [])
vi.mock('../../../src/main/cli/compute', () => {
  loaded.push('compute')
  return { runCompute: async () => ({}), formatCompute: () => 'compute text', computeJson: () => 'compute json' }
})
vi.mock('../../../src/main/cli/host-bindings', () => {
  loaded.push('host-bindings')
  return { runHostBindings: async () => ({ text: 'bindings text', data: {} }) }
})

const { runCli } = await import('../../../src/main/cli')

const out: string[] = []
const io = { fetch: (async () => new Response('[]')) as typeof fetch, stdout: (text: string) => { out.push(text) }, stderr: () => {}, env: { ADF_DAEMON_TOKEN: 'test' } }
beforeEach(() => { out.length = 0 })

it('loads each command module only for its own command', async () => {
  expect(await runCli(['agents'], io)).toBe(0)
  expect(loaded).toEqual([])
  expect(await runCli(['compute'], io)).toBe(0)
  expect(loaded).toEqual(['compute'])
  expect(await runCli(['host-bindings'], io)).toBe(0)
  expect(loaded).toEqual(['compute', 'host-bindings'])
  expect(out.slice(1)).toEqual(['compute text\n', 'bindings text\n'])
})
