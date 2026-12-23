import { afterEach, describe, expect, it, vi } from 'vitest'
import { installWebViewport } from '../../src/web/viewport'
import { isCompactWebLayout } from '../../src/renderer/hooks/useCompactWebLayout'

function browser(compact = true, visual = true) {
  const properties = new Map<string, string>()
  const root = { dataset: {} as Record<string, string>, style: {
    setProperty: (name: string, value: string) => properties.set(name, value),
    removeProperty: (name: string) => properties.delete(name),
  } }
  const media = Object.assign(new EventTarget(), { matches: compact })
  const viewport = Object.assign(new EventTarget(), { height: 780, offsetTop: 0, scale: 1 })
  let pending: FrameRequestCallback | undefined
  const win = Object.assign(new EventTarget(), {
    document: { documentElement: root, activeElement: null }, innerHeight: 800, innerWidth: 390,
    matchMedia: () => media, visualViewport: visual ? viewport : null,
    requestAnimationFrame: (callback: FrameRequestCallback) => { pending = callback; return 1 },
    cancelAnimationFrame: () => { pending = undefined },
  })
  const focusComposer = () => Object.assign(win.document, { activeElement: { matches: (selector: string) => selector.includes('textarea') } })
  const resizeBoth = (height: number, width = win.innerWidth) => {
    win.innerWidth = width
    win.innerHeight = viewport.height = height
    win.dispatchEvent(new Event('resize'))
  }
  return { win: win as unknown as Window, media, viewport, root, properties, focusComposer, resizeBoth, flush: () => { const callback = pending; pending = undefined; callback?.(0) } }
}

afterEach(() => vi.unstubAllGlobals())

describe('compact browser viewport', () => {
  it('recognizes a keyboard that shrinks both viewports in steps, then restores padding even with focus', () => {
    const b = browser()
    const stop = installWebViewport(b.win)
    b.focusComposer()
    b.resizeBoth(720)
    b.flush()
    expect(b.root.dataset.webKeyboard).toBeUndefined()
    b.resizeBoth(620)
    b.flush()
    expect(b.root.dataset.webKeyboard).toBe('')
    b.resizeBoth(410)
    b.flush()
    expect(b.properties.get('--web-viewport-height')).toBe('410px')
    expect(b.root.dataset.webKeyboard).toBe('')
    b.resizeBoth(800)
    b.flush()
    expect(b.root.dataset.webKeyboard).toBeUndefined()
    stop()
  })

  it('does not mistake an unfocused resize or a rotation for the keyboard', () => {
    const b = browser()
    const stop = installWebViewport(b.win)
    b.resizeBoth(610)
    b.flush()
    expect(b.root.dataset.webKeyboard).toBeUndefined()
    b.focusComposer()
    b.resizeBoth(390, 800)
    b.flush()
    expect(b.root.dataset.webKeyboard).toBeUndefined()
    b.resizeBoth(220)
    b.flush()
    expect(b.root.dataset.webKeyboard).toBe('')
    stop()
  })

  it('follows the keyboard visible height and pan, and restores on dismiss', () => {
    const b = browser()
    const stop = installWebViewport(b.win)
    b.viewport.height = 350
    b.viewport.offsetTop = 48
    b.viewport.dispatchEvent(new Event('resize'))
    b.viewport.dispatchEvent(new Event('scroll'))
    b.flush()
    expect(b.properties.get('--web-viewport-height')).toBe('350px')
    expect(b.root.dataset.webKeyboard).toBe('')
    expect(b.properties.get('--web-viewport-top')).toBe('48px')
    b.viewport.height = 780
    b.viewport.offsetTop = 0
    b.viewport.dispatchEvent(new Event('resize'))
    b.flush()
    expect(b.properties.get('--web-viewport-height')).toBe('780px')
    expect(b.properties.get('--web-viewport-top')).toBe('0px')
    expect(b.root.dataset.webKeyboard).toBeUndefined()
    stop()
    b.viewport.dispatchEvent(new Event('resize'))
    b.flush()
    expect(b.properties.size).toBe(0)
    expect(b.root.dataset.compactWeb).toBeUndefined()
  })

  it('does not resize or reposition the app to counteract pinch zoom', () => {
    const b = browser()
    const stop = installWebViewport(b.win)
    b.viewport.scale = 2
    b.viewport.height = 390
    b.viewport.offsetTop = 120
    b.viewport.dispatchEvent(new Event('resize'))
    b.flush()
    expect(b.properties.get('--web-viewport-height')).toBe('780px')
    expect(b.properties.get('--web-viewport-top')).toBe('0px')
    stop()
  })

  it('leaves desktop alone and removes compact sizing after crossing the breakpoint', () => {
    const b = browser(false)
    const stop = installWebViewport(b.win)
    expect(b.properties.size).toBe(0)
    expect(b.root.dataset.compactWeb).toBeUndefined()
    b.media.matches = true
    b.media.dispatchEvent(new Event('change'))
    b.flush()
    expect(b.root.dataset.compactWeb).toBe('')
    b.media.matches = false
    b.media.dispatchEvent(new Event('change'))
    b.flush()
    expect(b.root.dataset.compactWeb).toBeUndefined()
    expect(b.properties.size).toBe(0)
    stop()
  })

  it('falls back to window height when the visual viewport API is absent', () => {
    const b = browser(true, false)
    const stop = installWebViewport(b.win)
    expect(b.properties.get('--web-viewport-height')).toBe('800px')
    stop()
  })

  it('never opts Electron into mobile layout even on a narrow touch display', () => {
    const b = browser()
    vi.stubGlobal('window', Object.assign(b.win, { adfApi: { platform: 'darwin' } }))
    expect(isCompactWebLayout()).toBe(false)
    Object.assign(b.win, { adfApi: { platform: 'web' } })
    expect(isCompactWebLayout()).toBe(true)
    b.media.matches = false
    expect(isCompactWebLayout()).toBe(false)
  })
})
