/**
 * Window globals for an agent panel mounted in node. `known`: the api calls a
 * test answers; any other never answers. The answer sends a window event, and
 * is false when a listener cancelled it.
 */
import { vi } from 'vitest'

export function stubPanelWindow(known: Record<string, unknown>): (event: string) => boolean {
  const noop = () => {}
  const listeners: Array<[string, (event: unknown) => void]> = []
  const api = new Proxy({ platform: 'linux', ...known } as Record<string, unknown>, {
    get: (target, p) => typeof p !== 'string' || p === 'then' ? undefined
      : p in target ? target[p] : () => (p.startsWith('on') ? noop : new Promise(noop)),
  })
  vi.stubGlobal('window', {
    location: { search: '' }, adfApi: api, innerWidth: 1400,
    addEventListener: (type: string, listener: (event: unknown) => void) => { listeners.push([type, listener]) },
    removeEventListener: (type: string, listener: unknown) => { const i = listeners.findIndex(([t, l]) => t === type && l === listener); if (i >= 0) listeners.splice(i, 1) },
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval: noop, requestAnimationFrame: () => 0, cancelAnimationFrame: noop,
  })
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('requestAnimationFrame', () => 0)
  vi.stubGlobal('cancelAnimationFrame', noop)
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: noop, removeItem: noop })
  vi.stubGlobal('document', { hidden: false, body: {}, documentElement: { dataset: {}, classList: { add: noop, remove: noop, contains: () => false }, style: { setProperty: noop, removeProperty: noop } }, activeElement: null, querySelector: () => null, addEventListener: noop, removeEventListener: noop })
  return (event) => {
    let kept = true
    for (const [type, listener] of [...listeners]) if (type === event) listener({ type, preventDefault: () => { kept = false } })
    return kept
  }
}
