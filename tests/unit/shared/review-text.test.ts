import { describe, expect, it } from 'vitest'
import { fileText, shownList, shownNames, shownSummary } from '../../../src/shared/utils/review-text'
import type { AgentConfigSummary } from '../../../src/shared/types/ipc.types'

describe('file text in a review', () => {
  it('shortens long text and keeps both ends', () => {
    const { text, shortenedFrom } = fileText(`start${'x'.repeat(500)}end`)
    expect(text).toHaveLength(80)
    expect(text).toMatch(/^startx+…x+end$/)
    expect(shortenedFrom).toBe(508)
  })

  it('numbers different names that look the same', () => {
    expect(shownNames(['github', 'git\u200bhub', 'git\u2060hub'])).toEqual(['github', '[1 of 2 look-alikes] git\uFFFDhub', '[2 of 2 look-alikes] git\uFFFDhub'])
    const long = (c: string) => `${'a'.repeat(60)}${c}${'b'.repeat(60)}`
    expect(shownNames([long('1'), long('2')]).map((n) => n.slice(0, 20))).toEqual(['[1 of 2 look-alikes]', '[2 of 2 look-alikes]'])
    expect(shownNames(['a b', 'a  b', 'caf\u00e9', 'cafe\u0301']).every((n) => n.startsWith('['))).toBe(true)
    // The same name twice is one name.
    expect(shownNames(['a', 'a'])).toEqual(['a', 'a'])
  })

  it('quotes a name that could pass for two entries', () => {
    expect(shownList(['gh (container), web', 'plain'])).toEqual(['"gh (container), web"', 'plain'])
  })

  it('leaves the summary it was given, and the IDs a dialog looks up, unchanged', () => {
    const summary = {
      name: 'a\u202eb', description: 'one\ntwo', identity: { agentDid: null, fileOwnerDid: null }, computeTier: 'shared', autostart: false,
      tools: [{ name: 'x\u200b', enabled: true, notable: true }], mcpServers: [{ name: 'm\u200b', npmPackage: 'p\u200b' }], triggers: [],
      messaging: { mode: 'proactive' }, network: { wsConnections: [], serving: null, adapters: [] }, security: { tableProtections: [] },
      provider: { configuredId: 'id\u200b', modelId: 'm', status: 'missing' },
    } as unknown as AgentConfigSummary
    const before = structuredClone(summary)
    const shown = shownSummary(summary)
    expect(summary).toEqual(before)
    expect(shown).toMatchObject({ name: 'a\uFFFDb', description: 'one two', tools: [{ name: 'x\uFFFD', notable: true }], mcpServers: [{ name: 'm\uFFFD', npmPackage: 'p\uFFFD' }] })
    expect(shown.provider).toEqual(before.provider)
  })
})
