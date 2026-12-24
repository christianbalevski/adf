import { describe, expect, it } from 'vitest'
import { cleanText, fileText, shownList, shownNames, shownSummary } from '../../../src/shared/utils/review-text'
import type { AgentConfigSummary } from '../../../src/shared/types/ipc.types'

describe('file text in a review', () => {
  it('shortens long text and keeps both ends', () => {
    const { text, shortenedFrom } = fileText(`start${'x'.repeat(500)}end`)
    expect(text).toHaveLength(80)
    expect(text).toMatch(/^startx+…x+end$/)
    expect(shortenedFrom).toBe(508)
  })

  it('keeps invisible characters that are part of a word or an emoji', () => {
    const family = '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}'
    for (const text of ['می\u200cخواهم', 'क्\u200dष', 'ශ්\u200dරී', family, '\u{1F44B}\u{1F3FD}', '❤\ufe0f', '\u{1F3F3}\ufe0f\u200d\u{1F308}', '1\ufe0f\u20e3', '葛\u{E0100}']) {
      expect(cleanText(text), text).toBe(text)
    }
    expect(cleanText('東京\u3000支社')).toBe('東京 支社')
  })

  it('replaces them anywhere else', () => {
    for (const [text, shown] of [['git\u200dhub', 'git\uFFFDhub'], ['می\u200c\u200cخ', 'می\uFFFD\uFFFDخ'], ['می\u200c', 'می\uFFFD'], ['a\ufe0f', 'a\uFFFD'], ['1\ufe0f', '1\uFFFD'], ['❤\ufe0f\ufe0f', '❤\ufe0f\uFFFD'], ['\u{1F468}\u200d', '\u{1F468}\uFFFD']]) {
      expect(cleanText(text)).toBe(shown)
    }
  })

  it('numbers names that differ only in characters the filter keeps', () => {
    expect(shownNames(['می\u200cخواهم', 'میخواهم', '❤', '❤\ufe0f', '東\u3000京', '東 京']).map((n) => n.slice(0, 20)))
      .toEqual(['[1 of 2 look-alikes]', '[2 of 2 look-alikes]', '[1 of 2 look-alikes]', '[2 of 2 look-alikes]', '[1 of 2 look-alikes]', '[2 of 2 look-alikes]'])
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
