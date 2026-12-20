import { useCallback, useState, type ReactElement } from 'react'
import { flushSync } from 'react-dom'

// One observer for the whole sidebar. Expand the visible area of each
// scroller (both Running and the folder tree) to mount rows ahead of scroll.
const reveal = new WeakMap<Element, () => void>()
let observer: IntersectionObserver | undefined

function DeferredRow({ eager, children }: { eager: boolean; children: ReactElement }) {
  const [mounted, setMounted] = useState(eager)
  const observe = useCallback((el: HTMLDivElement | null) => {
    if (!el) return
    const margins = { rootMargin: '400px 0px', scrollMargin: '400px 0px' }
    const io = observer ??= new IntersectionObserver(entries => {
      for (const entry of entries) if (entry.isIntersecting) reveal.get(entry.target)?.()
    }, margins)
    reveal.set(el, () => setMounted(true))
    io.observe(el)
    return () => {
      io.unobserve(el)
      reveal.delete(el)
    }
  }, [])

  // A mounted row stays mounted across scrolls and changes in list position.
  if (eager && !mounted) setMounted(true)
  if (mounted || eager) return <div className="sidebar-row">{children}</div>
  return (
    <div
      ref={observe}
      style={{ height: 'var(--sidebar-agent-height, 22px)' }}
      tabIndex={0}
      onFocus={(event) => {
        // Tab can reach a row before the observer does, in either direction.
        const el = event.currentTarget
        const backwards = event.relatedTarget instanceof Node &&
          !!(el.compareDocumentPosition(event.relatedTarget) & Node.DOCUMENT_POSITION_FOLLOWING)
        flushSync(() => setMounted(true))
        const controls = el.querySelectorAll<HTMLElement>('button:enabled, [tabindex="0"]')
        controls[backwards ? controls.length - 1 : 0]?.focus()
      }}
    />
  )
}

// The first screen and variable-height folders render immediately. Keep the
// same keyed parent when a running agent moves into or out of the first screen.
export function renderAgentRows<T>(rows: T[], render: (row: T) => ReactElement, isFolder?: (row: T) => boolean) {
  return rows.map((row, index) => {
    const child = render(row)
    if (isFolder?.(row) || typeof IntersectionObserver === 'undefined') return child
    return <DeferredRow key={child.key} eager={index < 48}>{child}</DeferredRow>
  })
}
