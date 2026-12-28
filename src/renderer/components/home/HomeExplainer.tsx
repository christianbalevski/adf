import { useCallback, useEffect, useRef, useState } from 'react'
import { useAppStore } from '../../stores/app.store'
import { useHomeProviders } from './HomeProviders'
import { keyProblemText } from '../providers/provider-ready'
import { usePrefersReducedMotion } from '../orbital/orbital-env'
import { NextAgentOrbital } from './NextAgentIdentity'
import type { OrbitalCreature } from '../orbital/orbital-creature'
import { SpeechBubble } from '../common/SpeechBubble'

/** Quips by reroll count, highest first so one roll shows one line. */
const SPIN_LINES: ReadonlyArray<readonly [number, string]> = [
  [15, "Ok chill! This thing was vibe coded, don't break it!"],
  [12, 'I guess not lol'],
  [8, "Can't find what you're looking for? Maybe the next spin will be it"],
  [4, 'You can rename it later.'],
]
/** Brand speech timing: types at 30 ms per char, holds, fades over 220 ms. */
const TYPE_MS = 30
const HOLD_MS = 3000
const FADE_MS = 220

export interface Quip { id: number; text: string }

/**
 * The orbital's reaction to rerolls of this agent: the obvious at four, then
 * a nudge, a shrug, and a plea. Each line once per agent; `reset` (after a
 * send) starts the count over for the next one.
 */
export function useRerollQuips(): { quip: Quip | null; spin: () => void; reset: () => void } {
  const spins = useRef(0)
  const said = useRef<Set<number>>(new Set())
  const [quip, setQuip] = useState<Quip | null>(null)
  const spin = useCallback(() => {
    spins.current += 1
    const hit = SPIN_LINES.find(([at]) => spins.current >= at && !said.current.has(at))
    if (!hit) return
    said.current.add(hit[0])
    setQuip((q) => ({ id: (q?.id ?? 0) + 1, text: hit[1] }))
  }, [])
  const reset = useCallback(() => {
    spins.current = 0
    said.current.clear()
    setQuip(null)
  }, [])
  return { quip, spin, reset }
}

/**
 * Sit beside the 112px orbital only when there is room on its right for the
 * 12px gap, the full 220px bubble and a margin. Otherwise sit above it.
 * Types in, holds, fades; under reduced motion it shows whole and hides
 * without a fade. Never takes pointer events. Screen readers get the whole
 * line once, politely.
 */
function QuipBubble({ quip }: { quip: Quip | null }) {
  const reduce = usePrefersReducedMotion()
  const [typed, setTyped] = useState(0)
  const [on, setOn] = useState(false)
  const text = quip?.text ?? ''
  useEffect(() => {
    if (!quip) { setOn(false); return }
    const len = quip.text.length
    setOn(true)
    setTyped(reduce ? len : 0)
    const start = performance.now()
    const typer = reduce ? null : setInterval(() => {
      const n = Math.min(len, Math.floor((performance.now() - start) / TYPE_MS))
      setTyped(n)
      if (n >= len && typer) clearInterval(typer)
    }, TYPE_MS)
    const hide = setTimeout(() => setOn(false), len * TYPE_MS + HOLD_MS)
    return () => { if (typer) clearInterval(typer); clearTimeout(hide) }
  }, [quip, reduce])

  return (
    <>
      <span className="sr-only" aria-live="polite">{on ? text : ''}</span>
      {quip && (
        <SpeechBubble
          tail="responsive"
          className="pointer-events-none absolute z-10 w-max max-w-[220px] @max-[600px]:bottom-full @max-[600px]:left-1/2 @max-[600px]:mb-2 @max-[600px]:-translate-x-1/2 @min-[600px]:left-full @min-[600px]:top-3 @min-[600px]:ml-3"
          style={{ opacity: on ? 1 : 0, transition: reduce ? 'none' : `opacity ${FADE_MS}ms ease` }}
        >
          {/* The full line holds the size so the bubble does not grow while typing. */}
          <span aria-hidden className="grid">
            <span className="invisible col-start-1 row-start-1">{text}</span>
            <span className="col-start-1 row-start-1">{text.slice(0, typed)}</span>
          </span>
        </SpeechBubble>
      )}
    </>
  )
}

/**
 * The orbital uses the identity the created agent will adopt. The name is
 * the composer's name chip (roll or type), rendered into `nameSlot`; below it
 * `children` (where the agent will be created). The orbital is alive
 * (NextAgentOrbital), turns as the name is typed and says something after a
 * few rerolls.
 */
export function HomeExplainer({ did, quip, creature, nameSlot, children }: {
  did: string | null
  quip: Quip | null
  creature: OrbitalCreature
  nameSlot: (el: HTMLElement | null) => void
  children?: React.ReactNode
}) {
  const name = useAppStore((s) => s.homeName)?.trim() ?? ''
  const { loaded, loadFailed, selected, selectedReady, selectedKeyProblem } = useHomeProviders()
  const intro = loadFailed ? 'Could not load provider settings. Your draft is still here.'
    : !loaded || selectedReady
    ? 'Your first message creates a new agent.'
    : selectedKeyProblem ? keyProblemText(selectedKeyProblem)
    : selected ? 'Finish setting up your provider to send your first message.'
    : 'Connect a provider with a subscription, API key or local model.'
  return (
    <div className="@container mx-auto flex w-full max-w-2xl flex-col items-center px-2 text-center text-[var(--adf-ui-text-subtle)]">
      <div className="home-orbital mb-3">
        <NextAgentOrbital did={did} spinImpulse={name.length} creature={creature}>
          <QuipBubble quip={quip} />
        </NextAgentOrbital>
      </div>
      <p className="flex max-w-full items-center justify-center gap-1.5 whitespace-nowrap text-[24px] font-medium leading-8 tracking-tight text-[var(--ink)]">
        Hi, I&apos;m <span ref={nameSlot} className="inline-flex min-h-8 min-w-0" />
      </p>
      <p className="mt-2 text-[14px] leading-5 text-[var(--ink-muted)]">{intro}</p>
      {children}
    </div>
  )
}
