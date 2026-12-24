import { useCallback, useRef, useState, type Ref, type RefCallback } from 'react'
import type { ApprovalView } from '../../../shared/utils/approval-text'

/**
 * The text of a pending call, whole. `clipped` shows only its start, for a
 * surface that then leads to the full request instead of approving.
 */
export function ApprovalText({ view, clipped, ref }: { view: ApprovalView; clipped?: boolean; ref?: Ref<HTMLDivElement> }) {
  return (
    <div ref={ref} data-approval-text={clipped ? 'clipped' : 'whole'} className="text-[11px] leading-4 text-[var(--adf-ui-text)]">
      <div className={clipped ? 'max-h-24 overflow-hidden' : undefined}>
        {view.rows.map((row, i) => (
          // The rest of a long row hangs under it, so it cannot pass for a row of its own.
          <div
            key={i}
            className={`whitespace-break-spaces [overflow-wrap:anywhere] ${i === 0 ? '' : 'font-mono'}`}
            style={{ paddingLeft: `${row.indent + 2}ch`, textIndent: '-2ch' }}
          >
            {row.text || ' '}
          </div>
        ))}
      </div>
      {clipped && <div className="text-[var(--adf-ui-text-muted)]">Not shown in full.</div>}
    </div>
  )
}

/** Whether every edge of `element` is in the window and in each box that scrolls or clips it. */
export function wholeOnScreen(element: HTMLElement | null): boolean {
  if (!element?.getBoundingClientRect) return false
  const text = element.getBoundingClientRect()
  const inside = (box: { top: number; bottom: number; left: number; right: number }) =>
    text.top >= box.top - 1 && text.bottom <= box.bottom + 1 && text.left >= box.left - 1 && text.right <= box.right + 1
  if (text.height <= 0 || !inside({ top: 0, left: 0, bottom: window.innerHeight, right: window.innerWidth })) return false
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(parent)
    if ((overflowX !== 'visible' || overflowY !== 'visible') && !inside(parent.getBoundingClientRect())) return false
  }
  return true
}

/**
 * Whether the text that gets `ref` is whole on screen: `whole` for what a
 * button says, followed while the text scrolls; `now` to decide a click.
 */
export function useWholeOnScreen(): { ref: RefCallback<HTMLDivElement>; whole: boolean; now: () => boolean } {
  const text = useRef<HTMLDivElement | null>(null)
  const [whole, setWhole] = useState(true)
  const ref = useCallback((element: HTMLDivElement | null) => {
    text.current = element
    if (!element || typeof IntersectionObserver === 'undefined') return
    const seen = new IntersectionObserver(() => setWhole(wholeOnScreen(element)), { threshold: [0, 0.98, 0.985, 0.99, 0.995, 1] })
    seen.observe(element)
    return () => {
      text.current = null
      seen.disconnect()
    }
  }, [])
  return { ref, whole, now: useCallback(() => wholeOnScreen(text.current), []) }
}

/**
 * Whether the end of `text` was on screen in the scrolling box that gets
 * `box`. Another text is read anew. A box without a size is not on screen.
 */
export function useReadToEnd(text: string): { box: RefCallback<HTMLElement>; read: boolean } {
  const [readText, setReadText] = useState<string | null>(null)
  const box = useCallback((element: HTMLElement | null) => {
    if (!element) return
    const check = (): void => {
      if (element.clientHeight > 0 && element.scrollTop + element.clientHeight >= element.scrollHeight - 2) setReadText(text)
    }
    check()
    element.addEventListener('scroll', check)
    const size = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(check)
    size?.observe(element)
    for (const child of Array.from(element.children)) size?.observe(child)
    return () => {
      element.removeEventListener('scroll', check)
      size?.disconnect()
    }
  }, [text])
  return { box, read: readText === text }
}
