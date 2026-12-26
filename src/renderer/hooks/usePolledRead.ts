import { useRef, useState } from 'react'
import { usePollWhenVisible } from './usePollWhenVisible'

/**
 * What `read` answered last, read again every `everyMs` while the window is
 * shown. A failed read keeps the last value and sets `error`. An answer that
 * arrives after a later one is dropped: it would bring back what has changed.
 */
export function usePolledRead<T>(read: (() => Promise<T>) | undefined, everyMs: number, options: { enabled?: boolean; restartOn?: string } = {}) {
  const [value, setValue] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const reads = useRef({ started: 0, shown: 0 })
  const load = async (): Promise<void> => {
    if (!read) return
    const number = ++reads.current.started
    let show: () => void
    try {
      const found = await read()
      show = () => { setValue(() => found); setError(null) }
    } catch (err) {
      show = () => setError(err instanceof Error ? err.message : String(err))
    }
    if (number < reads.current.shown) return
    reads.current.shown = number
    show()
  }
  usePollWhenVisible(() => { void load() }, everyMs, { ...options, enabled: options.enabled !== false && !!read })
  return { value, error, load }
}
