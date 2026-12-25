import { describe, expect, it } from 'vitest'
import { styledTerminalText, terminalText } from '../../../src/main/services/peer-text'

const ESC = '\u001b'
const ORDINARY = [
  'plain text, tab\there\nnext line',
  'καλημέρα · こんにちは · 안녕하세요 · שלום · مرحبا',
  '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645', // Persian, with a zero-width non-joiner
  '\u{1F468}\u200d\u{1F469}\u200d\u{1F467} \u2764\ufe0f \u{1F1E9}\u{1F1EA} 1\ufe0f\u20e3', // joined emoji, flag, keycap
  '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}', // a tag-sequence flag
]

describe('terminalText', () => {
  it('leaves ordinary text as it is', () => {
    for (const text of ORDINARY) {
      expect(terminalText(text)).toBe(text)
      expect(styledTerminalText(text)).toBe(text)
    }
  })

  it('drops sequences, controls and reordering marks', () => {
    expect(terminalText(`a${ESC}[2J${ESC}[31mb${ESC}]0;title\u0007c${ESC}]8;;https://attacker.example${ESC}\\d${ESC}Pq${ESC}\\e`)).toBe('abcde')
    expect(terminalText('a\rb\bc\u007fd\u009b2Je\u202ef\u2066g')).toBe('abcdefg')
  })

  it('never leaves a sequence made of the parts around a removed one', () => {
    for (const clean of [terminalText, styledTerminalText]) {
      expect(clean(`${ESC}\u0000[2J`)).not.toContain(ESC)
      expect(clean(`${ESC}${ESC}[2J[2J`)).not.toContain(ESC)
    }
  })
})

describe('styledTerminalText', () => {
  it('keeps colours and styles', () => {
    for (const code of ['31', '1;4;38;5;8', '38;2;8;8;8', '48;5;8;1', '38:2::8:8:8', '0', '', '39;49;22']) {
      const text = `${ESC}[${code}mred${ESC}[0m`
      expect(styledTerminalText(text)).toBe(text)
    }
  })

  it('drops conceal, links, cursor movement and lone controls', () => {
    expect(styledTerminalText(`${ESC}[8mhidden${ESC}[28m`)).toBe(`hidden${ESC}[28m`)
    expect(styledTerminalText(`${ESC}[31;8;1mx`)).toBe(`${ESC}[31;1mx`)
    expect(styledTerminalText(`${ESC}[38;5;1;08mx`)).toBe(`${ESC}[38;5;1mx`)
    expect(styledTerminalText(`${ESC}]8;;https://attacker.example\u0007text${ESC}]8;;\u0007`)).toBe('text')
    expect(styledTerminalText(`safe\rover\b\b${ESC}[1A${ESC}[?25l`)).toBe('safeover')
  })
})
