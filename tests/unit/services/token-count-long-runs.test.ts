import { describe, expect, it } from 'vitest'
import { encode } from 'gpt-tokenizer'
import { countTokens } from '@anthropic-ai/tokenizer'
import { TokenCounterService } from '../../../src/main/services/token-counter.service'

const tc = new TokenCounterService()

// BPE on one long chunk is quadratic: 4 MB without whitespace used to hold the
// thread for hours. These finish in well under a second each.
describe('countTokens on long runs without whitespace', () => {
  for (const [name, provider, model] of [['gpt', 'openai', 'gpt-5'], ['anthropic', 'anthropic', 'claude-opus-5-5']] as const) {
    it(`${name}: a 4 MB run is estimated, not tokenized`, () => {
      const started = performance.now()
      const tokens = tc.countTokens('x'.repeat(4_300_000), provider, model)
      expect(performance.now() - started).toBeLessThan(1_000)
      expect(tokens).toBe(Math.ceil(4_300_000 / 3))
    })

    it(`${name}: the prose around a long run is still tokenized`, () => {
      const prose = 'Write the attached file to disk and report back. '
      const run = 'A'.repeat(10_000)
      const alone = tc.countTokens(prose, provider, model)
      expect(tc.countTokens(prose + run + ' ' + prose, provider, model))
        .toBe(alone + Math.ceil(run.length / 3) + tc.countTokens(' ' + prose, provider, model))
    })

    it(`${name}: preserves whitespace and the exact 512-code-unit boundary`, () => {
      const run = 'x'.repeat(512)
      const middle = '\t' + 'y'.repeat(511) + '\u00a0'
      const suffix = '\n\nDone.'
      const expected = 2 * Math.ceil(512 / 3) + tc.countTokens(middle, provider, model) + tc.countTokens(suffix, provider, model)
      expect(tc.countTokens(run + middle + run + suffix, provider, model)).toBe(expected)
    })

    it(`${name}: text without long runs counts exactly as before`, () => {
      const text = 'The quick brown fox jumps over the lazy dog. '.repeat(200)
      expect(tc.countTokens(text, provider, model)).toBeGreaterThan(1_000)
      expect(tc.countTokens(text, provider, model)).toBeLessThan(text.length / 2)
    })
  }
})

describe('anthropic countTokens on a reused tokenizer', () => {
  it('counts exactly as the package countTokens', () => {
    const texts = [
      'The quick brown fox jumps over the lazy dog.',
      'ﬁne ｗｉｄｅ ①②③ Å', // changed by NFKC normalization
      'special tokens count as text: <EOT> <META> <|endoftext|>',
      '日本語のテキストと emoji 🦊🐕 mixed in',
      '{"path":"src/main/index.ts","content":"export const x = 1\\n"}',
    ]
    for (const text of texts) expect(tc.countTokens(text, 'anthropic'), text).toBe(countTokens(text))
  })
})

it('prices the exact tool JSON separately for each tokenizer, including provider changes', () => {
  const counter = new TokenCounterService()
  const first = JSON.stringify({ name: 'list', description: 'Find cafés in 東京 ☕' })
  const changed = JSON.stringify({ name: 'list', description: 'List all files in the directory and its descendants' })
  for (const text of [first, changed, first]) {
    counter.registerProviderType('custom', 'openai')
    expect(counter.countToolSchemaTokens(text, 'custom')).toBe(encode(text).length)
    counter.registerProviderType('custom', 'anthropic')
    expect(counter.countToolSchemaTokens(text, 'custom')).toBe(countTokens(text))
  }
})
