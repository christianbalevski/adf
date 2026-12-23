import { describe, expect, it, vi } from 'vitest'

const strip = vi.hoisted(() => ({ fail: false }))

vi.mock('node:module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:module')>()
  return {
    ...actual,
    stripTypeScriptTypes: (...args: Parameters<typeof actual.stripTypeScriptTypes>) => {
      if (strip.fail) throw new Error('unsupported syntax')
      return actual.stripTypeScriptTypes(...args)
    },
  }
})

const { transpileTs } = await import('../../../src/main/runtime/ts-transpiler')

describe('transpileTs', () => {
  it("strips types with Node's built-in", async () => {
    expect(await transpileTs('export const a: number = 1', 'a.ts')).toContain('export const a = 1')
  })

  it('falls back to sucrase when the built-in throws', async () => {
    strip.fail = true
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const code = await transpileTs('export const b: string = "x"', 'b.ts')
      expect(code).toContain('export const b = "x"')
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('falling back to sucrase'))
    } finally {
      strip.fail = false
      warn.mockRestore()
    }
  })
})
