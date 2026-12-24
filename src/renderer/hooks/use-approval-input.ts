import { useEffect, useRef, useState } from 'react'

/** Where the on-demand fetch of an approval's raw input stands. */
export type ApprovalInputFetch =
  | { status: 'loading' }
  | { status: 'loaded'; input: unknown }
  | { status: 'unavailable'; reason?: string }

const LOADING: ApprovalInputFetch = { status: 'loading' }

/**
 * The line a surface shows about the arguments: none once they are there,
 * otherwise that they are loading or unavailable and why. Never an empty
 * body with no word on it.
 */
export function approvalInputNotice(fetch: ApprovalInputFetch): string | undefined {
  if (fetch.status === 'loaded') return undefined
  if (fetch.status === 'loading') return 'Loading arguments…'
  return fetch.reason ? `Arguments unavailable: ${fetch.reason}` : 'Arguments unavailable'
}

/**
 * The arguments of a pending approval. The snapshots do not carry them: they
 * can be large and hold values. `key` names the request, null for none; a new
 * one never shows the arguments of the one before. `load` is undefined when
 * the runtime cannot send them.
 */
export function useApprovalInput(key: string | null, load: (() => Promise<unknown> | undefined) | undefined): ApprovalInputFetch {
  const [state, setState] = useState<{ key: string | null; fetch: ApprovalInputFetch }>({ key: null, fetch: LOADING })
  const latest = useRef(load)
  latest.current = load
  useEffect(() => {
    if (key === null) return
    let cancelled = false
    const done = (fetch: ApprovalInputFetch): void => { if (!cancelled) setState({ key, fetch }) }
    const answer = latest.current?.()
    if (!answer) {
      done({ status: 'unavailable', reason: 'this runtime cannot send arguments' })
      return
    }
    answer.then(
      (input) => done(input != null ? { status: 'loaded', input } : { status: 'unavailable', reason: 'the runtime no longer has this request' }),
      (err: unknown) => done({ status: 'unavailable', reason: err instanceof Error ? err.message : String(err) }),
    )
    return () => { cancelled = true }
  }, [key])
  return state.key === key ? state.fetch : LOADING
}
