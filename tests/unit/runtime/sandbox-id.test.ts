import { describe, expect, it } from 'vitest'
import { sandboxIdFor } from '../../../src/main/runtime/sandbox-id'

describe('sandboxIdFor', () => {
  it('leaves ordinary ids and file paths readable', () => {
    expect(sandboxIdFor('agent-1')).toBe('agent-1')
    expect(sandboxIdFor('/agents/a.adf', 'fn', 'lib/my file.ts')).toBe('/agents/a.adf:fn:lib/my file.ts')
  })

  it('gives different parts different ids', () => {
    const parts = [
      ['a', 'fn', 'b'], ['a:fn', 'b'], ['a:fn:b'], ['a', 'fn:b'], ['a%3Afn', 'b'], ['a%253Afn', 'b'],
      ['a', 'tap', 'n', 'f'], ['a', 'tap', 'n:f'], ['a', 'tap:n', 'f'],
    ]
    expect(new Set(parts.map(([agent, ...rest]) => sandboxIdFor(agent, ...rest))).size).toBe(parts.length)
  })
})
