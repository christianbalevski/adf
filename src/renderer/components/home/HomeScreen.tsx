import { useCallback, useEffect, useState } from 'react'
import { trackedDirsActions, useTrackedDirs } from '../../hooks/useTrackedDirs'
import { useAppStore } from '../../stores/app.store'
import { useRuntimes } from '../../stores/runtimes.store'
import { CONNECTION_STATE_LABELS } from '../../../shared/types/connection.types'
import { LOCAL_RUNTIME, type RuntimeId } from '../../../shared/runtime-tag'
import { SettingsRuntimeProvider } from '../settings/settings-runtime'
import { useHomeRuntime } from './home-runtime'
import { useMesh } from '../../hooks/useMesh'
import { useDashboardData } from './useDashboardData'
import { HomeComposer } from './HomeComposer'
import { HomeStatusLine } from './HomeStatusLine'
import { HomeProvidersProvider } from './HomeProviders'
import { HomeExplainer, useRerollQuips } from './HomeExplainer'
import { useHomeCreature, useIdentityDraft } from './NextAgentIdentity'
import { useCompactWebLayout } from '../../hooks/useCompactWebLayout'

/** A first message on Home creates an agent. Going Home leaves any open agent intact. */
export function HomeScreen() {
  const { loadDirectories } = useTrackedDirs()
  const { enableMesh } = useMesh()
  const runtime = useHomeRuntime()

  // Auto-enable mesh on launch if the user had it on last session, and
  // load the tracked directories so the sidebar sees the list.
  useEffect(() => {
    loadDirectories()
    window.adfApi?.getSettings().then((s) => {
      if (s?.meshEnabled) enableMesh()
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Everything below belongs to one runtime (its identity draft, providers,
  // templates, folders): a new runtime remounts it. Providers read the
  // runtime through the Settings runtime context.
  const body = <HomeBody key={runtime} runtime={runtime} />
  return runtime === LOCAL_RUNTIME ? body : <SettingsRuntimeProvider runtimeId={runtime}>{body}</SettingsRuntimeProvider>
}

function HomeBody({ runtime }: { runtime: RuntimeId }) {
  const compact = useCompactWebLayout()
  const data = useDashboardData()
  // The next agent's DID, minted ahead so its orbital shows in the middle
  // while it is being named. The composer's create adopts exactly this one.
  const identity = useIdentityDraft(runtime)
  // One reroll: a new name brings a new identity (so a new orbital), and the
  // orbital comments on the count. Typing a name keeps the identity.
  const quips = useRerollQuips()
  const { renew } = identity
  const { spin, reset: resetQuips } = quips
  const onReroll = useCallback(() => { renew(); spin() }, [renew, spin])
  // The orbital as a creature: a send excites it, and its phase runs fast
  // while the agent is being made.
  const creature = useHomeCreature()
  const onSending = useCallback((on: boolean) => {
    creature.setBusy(on)
    if (!on) return
    const now = performance.now()
    creature.activity(now)
    creature.spin(8)
    creature.hop(now, 0.12, 320)
  }, [creature])
  // The greeting holds the name chip; the composer owns its state and renders it there.
  const [nameSlot, setNameSlot] = useState<HTMLElement | null>(null)

  // A remote's tracked folders, for the folder chip (This computer's load above).
  useEffect(() => {
    if (runtime !== LOCAL_RUNTIME) void trackedDirsActions(runtime).loadDirectories().catch(() => {})
  }, [runtime])

  return (
    <HomeProvidersProvider>
      <div data-compact-home={compact ? '' : undefined} className="relative flex min-h-0 flex-1 flex-col overflow-y-auto">
        {/* On a phone only the introduction scrolls, keeping the input above the keyboard. */}
        <div className={compact ? 'flex min-h-0 flex-1 flex-col overflow-y-auto' : 'contents'}>
          <div className={`mx-auto w-full max-w-3xl shrink-0 px-4 ${compact ? 'min-h-14 pt-2' : 'min-h-16 pt-8'}`}>
            <HomeStatusLine data={data} />
          </div>
          <div className={compact ? 'my-auto py-4' : 'mt-auto pb-12 pt-5'}>
            <HomeExplainer did={identity.draft?.did ?? null} quip={quips.quip} creature={creature} nameSlot={setNameSlot}>
              <RuntimeSelect runtime={runtime} />
            </HomeExplainer>
          </div>
        </div>
        <HomeComposer runtime={runtime} identity={identity} nameSlot={nameSlot} onReroll={onReroll} onCreated={resetQuips} onSending={onSending} />
      </div>
    </HomeProvidersProvider>
  )
}

/**
 * Where the next agent is created, under the greeting. Shown only while more
 * than one runtime is in the set; a runtime that is down cannot be picked.
 */
function RuntimeSelect({ runtime }: { runtime: RuntimeId }) {
  const runtimes = useRuntimes()
  const setHomeRuntime = useAppStore((s) => s.setHomeRuntime)
  if (runtimes.length < 2) return null
  return (
    <label className="mt-1 inline-flex max-w-full items-center gap-1 text-[13px] text-[var(--adf-ui-text-subtle)]">
      on
      <select
        value={runtime}
        onChange={(e) => setHomeRuntime(e.target.value)}
        aria-label="Runtime the new agent is created on"
        className="min-w-0 cursor-pointer truncate rounded-sm bg-transparent pr-0.5 font-medium text-[var(--adf-ui-text-muted)] outline-none hover:text-[var(--adf-ui-text)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--focus)]"
      >
        {runtimes.map((r) => (
          <option key={r.id} value={r.id} disabled={r.state !== 'connected'}>
            {r.state === 'connected' ? r.name : `${r.name} · ${CONNECTION_STATE_LABELS[r.state]}`}
          </option>
        ))}
      </select>
    </label>
  )
}
