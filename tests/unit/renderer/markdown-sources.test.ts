import { afterEach, describe, expect, it, vi } from 'vitest'

/** No DOM here: DOMPurify is a stub that records the policy and the attribute hook. */
type Attribute = { attrName: string; attrValue: string; keepAttr: boolean }
const purify = vi.hoisted(() => ({
  hook: undefined as undefined | ((node: { nodeName: string }, data: { attrName: string; attrValue: string; keepAttr: boolean }) => void),
  policies: [] as Array<{ FORBID_TAGS: string[] }>,
}))
vi.mock('dompurify', () => ({
  default: {
    addHook: (_name: string, hook: typeof purify.hook) => { purify.hook = hook },
    sanitize: (html: string, policy: { FORBID_TAGS: string[] }) => { purify.policies.push(policy); return html },
  },
}))
import { renderMarkdownToSafeHtml, sourceLeavesComputer } from '../../../src/renderer/utils/markdown'

const DESKTOP = 'file:///C:/adf/out/renderer/index.html'
const kept = (nodeName: string, attrName: string, attrValue: string): boolean => {
  const data: Attribute = { attrName, attrValue, keepAttr: true }
  purify.hook!({ nodeName }, data)
  return data.keepAttr
}
afterEach(() => { vi.unstubAllGlobals() })

describe('image sources in markdown', () => {
  it('on the desktop page, drops sources on another computer and keeps the rest', () => {
    vi.stubGlobal('document', { baseURI: DESKTOP })
    for (const source of ['//attacker.example/share/x.png', '\\\\attacker.example\\share\\x.png', '/\\attacker.example/x', ' /\t/attacker.example/x']) {
      expect(kept('IMG', 'src', source), source).toBe(false)
    }
    expect(kept('IMG', 'srcset', 'a.png 1x, //attacker.example/x.png 2x')).toBe(false)
    expect(kept('IMG', 'srcset', 'a.png 1x,//attacker.example/x.png 2x')).toBe(false)
    expect(kept('VIDEO', 'poster', '//attacker.example/x.png')).toBe(false)
    expect(kept('image', 'xlink:href', '//attacker.example/x.png')).toBe(false)
    for (const source of ['images/x.png', './x.png', '/x.png', 'data:image/png;base64,//8AAA', 'blob:null/1', 'adf-file://a/x.png', 'https://example.com//x.png', 'https://example.com/x?u=a,//b', 'http://example.com/x.png']) {
      expect(kept('IMG', 'src', source), source).toBe(true)
    }
    expect(kept('IMG', 'srcset', 'a.png 1x, b.png 2x')).toBe(true)
    expect(kept('A', 'href', '//example.com/page')).toBe(true)
    expect(kept('IMG', 'alt', '//example.com')).toBe(true)
  })

  it('changes nothing on an http(s) page', () => {
    for (const base of ['https://box-1.example/studio/', 'http://localhost:5173/']) expect(sourceLeavesComputer('//example.com/x.png', base)).toBe(false)
  })
})

describe('escaped source', () => {
  it('keeps task-list boxes and plain code; other sources get neither', () => {
    const html = renderMarkdownToSafeHtml('- [x] done\n\n&lt;b&gt;\n\n```ts\nlet a\n```\n', { escaped: true })
    expect(html).toContain('type="checkbox"')
    expect(html).toContain('&lt;b&gt;')
    expect(html).toContain('<code class="language-ts">')
    expect(purify.policies.at(-1)!.FORBID_TAGS).not.toContain('input')
    renderMarkdownToSafeHtml('x')
    expect(purify.policies.at(-1)!.FORBID_TAGS).toContain('input')
  })
})
