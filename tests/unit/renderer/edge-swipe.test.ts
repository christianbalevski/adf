import { afterEach, describe, expect, it, vi } from 'vitest'
import { attachEdgeSwipe } from '../../../src/renderer/components/layout/edge-swipe'

class Surface extends EventTarget {
  inert = false
  scrollLeft = 0
  scrollWidth = 390
  clientWidth = 390
  offsetWidth = 390
  scrollHeight = 600
  clientHeight = 600
  style = { transform: '' }
  closest = vi.fn(() => null as unknown)
}

function setup(swipe: Parameters<typeof attachEdgeSwipe>[4] = 'open-left') {
  const workspace = new Surface()
  const browser = Object.assign(new EventTarget(), {
    innerWidth: 390,
    getSelection: () => ({ isCollapsed: true }),
    matchMedia: () => ({ matches: true }),
  })
  vi.stubGlobal('Element', Surface)
  vi.stubGlobal('HTMLElement', Surface)
  vi.stubGlobal('window', browser)
  vi.stubGlobal('document', { querySelector: () => null })
  vi.stubGlobal('getComputedStyle', () => ({ overflowX: 'auto' }))
  const drawer = new Surface()
  const dismiss = swipe === 'dismiss-left' || swipe === 'dismiss-right'
  const surface = dismiss ? drawer : workspace
  if (dismiss) {
    workspace.inert = true
    drawer.closest.mockImplementation((selector?: string) => selector === '[role=dialog]' ? drawer : null)
  }
  const preview = vi.fn()
  const open = vi.fn()
  const cleanup = attachEdgeSwipe(workspace as unknown as HTMLElement, drawer as unknown as HTMLElement, preview, open, swipe)

  function send(type: string, x: number, y: number, time: number, count = 1, cancelable = true) {
    const event = new Event(type, { cancelable })
    Object.defineProperty(event, 'timeStamp', { value: time })
    Object.assign(event, { touches: Array.from({ length: count }, () => ({ clientX: x, clientY: y })) })
    if (type === 'touchend' && x !== 0) Object.assign(event, { changedTouches: [{ clientX: x, clientY: y }] })
    const target = type === 'touchstart' ? surface : browser
    target.dispatchEvent(event)
    return event.defaultPrevented
  }
  return {
    workspace, drawer, preview, open, cleanup, browser,
    start: (x = 8) => send('touchstart', x, 200, 0),
    move: (x: number, y = 200, time = 25, count = 1) => send('touchmove', x, y, time, count),
    passiveMove: (x: number, y: number) => send('touchmove', x, y, 25, 1, false),
    endAt: (x: number, y: number, time: number) => send('touchend', x, y, time, 0),
    end: (time = 350) => send('touchend', 0, 0, time, 0),
    cancel: () => send('touchcancel', 0, 0, 100, 0),
  }
}

afterEach(() => vi.unstubAllGlobals())

describe.each(['open-left', 'open-right'] as const)('loop gestures for %s', mode => {
  const x = (inset: number) => mode === 'open-left' ? inset : 390 - inset
  function loop() {
    const h = setup(mode)
    h.workspace.closest.mockImplementation((selector?: string) =>
      selector === '[data-mobile-loop]' ? h.workspace : null)
    return h
  }

  it('allows a thumb-width start, diagonal first sample and shorter deliberate pull', () => {
    const h = loop()
    h.start(x(43))
    expect(h.move(x(51), 209)).toBe(false)
    expect(h.move(x(78), 220, 120)).toBe(true)
    h.endAt(x(127), 228, 360)
    expect(h.open).toHaveBeenCalledOnce()
  })

  it('uses the release position on sparse flicks and reversed pulls', () => {
    const h = loop()
    h.start(x(30))
    h.passiveMove(x(49), 202)
    expect(h.preview).toHaveBeenCalledWith(true)
    h.endAt(x(70), 205, 93)
    h.start(x(8))
    h.move(x(142))
    h.endAt(x(16), 201, 240)
    expect(h.open).toHaveBeenCalledOnce()
  })

  it('recovers on the next swipe after a recycled row loses its touchend', () => {
    const h = loop()
    h.start(x(14))
    h.move(x(20))
    h.start(x(35))
    h.move(x(130))
    h.end()
    expect(h.open).toHaveBeenCalledOnce()
  })

  it('preserves vertical and off-edge scrolling and nested horizontal scroll positions', () => {
    const h = loop()
    h.start(x(32))
    h.move(x(39), 222)
    h.endAt(x(160), 360, 200)
    h.start(x(65))
    h.move(x(155))
    h.end()
    h.workspace.scrollWidth = 680
    h.workspace.scrollLeft = 90
    h.start(x(30))
    h.move(x(148))
    h.end()
    expect(h.preview).not.toHaveBeenCalled()
    expect(h.open).not.toHaveBeenCalled()
  })
})

describe('Agents edge swipe', () => {
  it('previews without opening until release and does not re-render per move', () => {
    const h = setup()
    expect(h.start()).toBe(false)
    expect(h.move(11)).toBe(false)
    expect(h.move(50)).toBe(true)
    expect(h.move(203)).toBe(true)
    expect(h.drawer.style.transform).toContain('-50%')
    expect(h.preview).toHaveBeenCalledExactlyOnceWith(true)
    expect(h.open).not.toHaveBeenCalled()
    h.end()
    expect(h.open).toHaveBeenCalledOnce()
    expect(h.drawer.style.transform).toBe('')
    expect(h.preview).toHaveBeenLastCalledWith(false)
  })

  it('accepts a short flick but not the same distance pulled slowly', () => {
    const h = setup()
    h.start()
    h.move(65)
    h.end()
    expect(h.open).not.toHaveBeenCalled()
    h.start()
    h.move(65)
    h.end(90)
    expect(h.open).toHaveBeenCalledOnce()
  })

  it('yields to ordinary swipes, scrolling, long presses and multi-touch', () => {
    const h = setup()
    h.start(42)
    expect(h.move(250)).toBe(false)
    h.end()
    h.start()
    expect(h.move(20, 227)).toBe(false)
    expect(h.move(200, 245)).toBe(false)
    h.end()
    h.start()
    expect(h.move(143, 203, 600)).toBe(false)
    h.end(800)
    h.start()
    expect(h.move(200, 200, 35, 2)).toBe(false)
    h.end()
    expect(h.preview).not.toHaveBeenCalled()
    expect(h.open).not.toHaveBeenCalled()
  })

  it('leaves dialogs, editable controls and horizontal scroll positions alone', () => {
    const h = setup()
    for (const block of [
      () => { h.workspace.inert = true },
      () => { h.workspace.inert = false; h.workspace.closest.mockReturnValue({}) },
      () => { h.workspace.closest.mockReturnValue(null); h.workspace.scrollLeft = 80 },
    ]) {
      block()
      h.start()
      expect(h.move(240)).toBe(false)
      h.end()
    }
    expect(h.open).not.toHaveBeenCalled()
  })

  it.each(['open-left', 'open-right'] as const)('allows %s over a file editor unless selecting text', mode => {
    const h = setup(mode)
    const start = mode === 'open-left' ? 8 : 382
    h.workspace.closest.mockImplementation((selector?: string) =>
      selector === '[contenteditable=true]' ? { matches: () => true } : null)
    h.browser.getSelection = () => ({ isCollapsed: false })
    h.start(start)
    expect(h.move(190)).toBe(false)
    h.end()
    h.browser.getSelection = () => ({ isCollapsed: true })
    h.start(start)
    expect(h.move(190)).toBe(true)
    h.end()
    expect(h.open).toHaveBeenCalledOnce()
  })

  it('cleans up reversed, interrupted and unmounted gestures', () => {
    const h = setup()
    for (const interrupt of [() => h.move(11), h.cancel, h.cleanup]) {
      h.start()
      h.move(230)
      interrupt()
      h.end()
      expect(h.preview).toHaveBeenLastCalledWith(false)
      expect(h.drawer.style.transform).toBe('')
    }
    h.start()
    expect(h.move(230)).toBe(false)
    expect(h.open).not.toHaveBeenCalled()
  })
})

describe('left-edge dismissal of Agent details', () => {
  it('slides details right and returns to the workspace without previewing Agents', () => {
    const { drawer, start, move, end, cancel, open: dismiss, preview } = setup('dismiss-right')
    start(8)
    expect(move(203)).toBe(true)
    expect(drawer.style.transform).toBe('translate3d(50%,0,0)')
    cancel()
    expect(drawer.style.transform).toBe('')
    expect(dismiss).not.toHaveBeenCalled()

    start(8)
    expect(move(203)).toBe(true)
    expect(dismiss).not.toHaveBeenCalled()
    end()
    expect(dismiss).toHaveBeenCalledOnce()
    expect(preview).not.toHaveBeenCalled()
  })

  it('ignores drags away from the edge and yields to a scrolled panel', () => {
    const { drawer, start, move, end, open: dismiss } = setup('dismiss-right')
    start(60)
    expect(move(300)).toBe(false)
    end()
    drawer.scrollWidth = 510
    drawer.scrollLeft = 80
    start(8)
    expect(move(210)).toBe(false)
    end()
    expect(dismiss).not.toHaveBeenCalled()
  })
})

describe('right-edge swipes', () => {
  it.each(['open-right', 'dismiss-left'] as const)('ignores the vertical scrollbar gutter for %s', mode => {
    const h = setup(mode)
    const surface = mode === 'open-right' ? h.workspace : h.drawer
    surface.clientWidth = 384
    surface.scrollHeight = 1392
    h.start(380)
    h.move(221)
    h.end()
    expect(h.open).toHaveBeenCalledOnce()
  })

  it('pulls details in from the right only on a leftward drag at that edge', () => {
    const h = setup('open-right')
    h.start(333)
    expect(h.move(110)).toBe(false)
    h.end()
    h.start(370)
    expect(h.move(385)).toBe(false)
    h.end()
    h.start(383)
    expect(h.move(188)).toBe(true)
    expect(h.drawer.style.transform).toBe('translate3d(50%,0,0)')
    expect(h.preview).toHaveBeenCalledExactlyOnceWith(true)
    expect(h.open).not.toHaveBeenCalled()
    h.end()
    expect(h.open).toHaveBeenCalledOnce()
  })

  it('dismisses the open list from its own surface without previewing another panel', () => {
    const h = setup('dismiss-left')
    h.start(384)
    expect(h.move(189)).toBe(true)
    expect(h.drawer.style.transform).toBe('translate3d(-50%,0,0)')
    expect(h.preview).not.toHaveBeenCalled()
    h.cancel()
    expect(h.drawer.style.transform).toBe('')
    expect(h.open).not.toHaveBeenCalled()
    h.start(384)
    h.move(110)
    h.end()
    expect(h.open).toHaveBeenCalledOnce()
  })

  it('holds focus through the closing animation and cancels pending dismissal on cleanup', () => {
    const h = setup('dismiss-left')
    h.browser.matchMedia = () => ({ matches: false })
    const slide = { cancel: vi.fn(), onfinish: vi.fn() }
    Object.assign(h.drawer, { animate: () => slide })
    h.start(384)
    h.move(110)
    h.end()
    expect(h.open).not.toHaveBeenCalled()
    expect(h.drawer.style.transform).toBe('translate3d(-100%,0,0)')
    h.cleanup()
    expect(slide.cancel).toHaveBeenCalled()
    slide.onfinish()
    expect(h.open).not.toHaveBeenCalled()
    expect(h.drawer.style.transform).toBe('')
  })

  it('defers to horizontal scrolling and nested dialogs on the right edge', () => {
    const h = setup('open-right')
    h.workspace.scrollWidth = 500
    h.start(384)
    expect(h.move(110)).toBe(false)
    h.end()
    h.workspace.scrollLeft = 110
    h.start(384)
    expect(h.move(110)).toBe(true)
    h.cancel()
    expect(h.open).not.toHaveBeenCalled()
    const list = setup('dismiss-left')
    list.drawer.closest.mockReturnValue({})
    list.start(384)
    expect(list.move(110)).toBe(false)
    list.end()
    expect(list.open).not.toHaveBeenCalled()
  })
})
