import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { useAppStore } from '../../stores/app.store'
import type { ProviderConfig, ProviderKeyStatus } from '../../../shared/types/ipc.types'
import { useProviderManager } from '../providers/useProviderManager'
import { useOwnedProviderList } from '../providers/useOwnedProviderList'
import { keyProblem, providerReady } from '../providers/provider-ready'
import { useSettingsRuntimeId } from '../settings/settings-runtime'
import { requestSettingsRuntime } from '../../stores/settings-runtime.store'
import { LOCAL_RUNTIME } from '../../../shared/runtime-tag'
import { isProviderAvailable, pickDefaultProvider } from '../../../shared/local-models/provider-availability'

type Manager = ReturnType<typeof useProviderManager>

export interface HomeProviders {
  providers: ProviderConfig[]
  loaded: boolean
  /** The first load failed. A failed refresh keeps the list that is there. */
  loadFailed: boolean
  reload: () => Promise<void>
  /** The providers the next agent can start on: the built-in local one only once it has a model. */
  usable: ProviderConfig[]
  status: Manager['status']
  /** The provider the next new agent starts on: the session pick, else the default. */
  selectedId: string | null
  selected: ProviderConfig | undefined
  /** The selected provider has a credential and a default model. */
  selectedReady: boolean
  /** The selected provider's stored key is missing or cannot be read. */
  selectedKeyProblem: ProviderKeyStatus | null
  /** Picks the provider for the next new agent. A different provider drops the model pick with it. */
  setHomeProviderId: (id: string | null) => void
  /** Model lists by provider id, filled on demand by `fetchModels`. */
  models: Manager['models']
  /** Asks main for one provider's model list; the chip calls it once per provider. */
  fetchModels: (id: string) => Promise<void>
  /**
   * Opens the provider sheet (the at-need one). Resolves with the provider
   * connected, now picked for the next new agent, or null when cancelled.
   * `repair`: open the selected provider’s form directly.
   */
  openPicker: (opts?: { repair?: boolean }) => Promise<string | null>
}

const Ctx = createContext<HomeProviders | null>(null)

/**
 * One provider list for the whole home screen, so the composer chip and the
 * setup action agree on what exists and neither has to poll the other. A
 * provider is connected through the at-need provider sheet
 * (ProviderSetupDialog): Done needs a key or a sign-in and a model, and
 * cancel takes back what it added.
 */
export function HomeProvidersProvider({ children }: { children: React.ReactNode }) {
  const homeProviderId = useAppStore((s) => s.homeProviderId)
  const setHomeProviderId = useAppStore((s) => s.setHomeProviderId)
  const setHomeModelId = useAppStore((s) => s.setHomeModelId)
  const connectProvider = useAppStore((s) => s.connectProvider)
  const sheetOpen = useAppStore((s) => s.providerSetupRequest !== null)
  const list = useOwnedProviderList()
  const { providers, localModels, setProviders, defaultProviderId, setDefaultProviderId, loaded, load, flushSave, saveFailure } = list
  const m = useProviderManager({ providers, setProviders, defaultProviderId, setDefaultProviderId, flushSave, saveFailure })
  const { status } = m
  const [loadFailed, setLoadFailed] = useState(false)
  const reload = useCallback(async () => {
    try {
      await load()
      setLoadFailed(false)
    } catch {
      setLoadFailed(true)
    }
  }, [load])

  // Settings may change the list while home is open; refresh on focus, but
  // never underneath the open sheet.
  const sheetOpenRef = useRef(sheetOpen)
  sheetOpenRef.current = sheetOpen
  useEffect(() => {
    const refresh = () => { if (!sheetOpenRef.current) void reload() }
    refresh()
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [reload])

  const selected = providers.find(p => p.id === homeProviderId)
    ?? pickDefaultProvider(providers, defaultProviderId, localModels)
  const selectedId = selected?.id ?? null
  useEffect(() => {
    if (homeProviderId && loaded && !providers.some((p) => p.id === homeProviderId)) setHomeProviderId(null)
  }, [homeProviderId, loaded, providers, setHomeProviderId])

  // A model id only means anything next to the provider it came from, so any
  // move to a different provider drops it. `undefined` = the list has not
  // settled yet, so the first resolved provider is not treated as a change.
  const modelProviderRef = useRef<string | null | undefined>(undefined)
  const pickProvider = useCallback((id: string | null) => {
    const next = id ?? pickDefaultProvider(providers, defaultProviderId, localModels)?.id ?? null
    if (modelProviderRef.current !== undefined && modelProviderRef.current !== next) setHomeModelId(null)
    modelProviderRef.current = next
    setHomeProviderId(id)
  }, [defaultProviderId, localModels, providers, setHomeModelId, setHomeProviderId])
  useEffect(() => {
    if (!loaded) return
    if (modelProviderRef.current === undefined) { modelProviderRef.current = selectedId; return }
    if (modelProviderRef.current === selectedId) return
    modelProviderRef.current = selectedId
    setHomeModelId(null)
  }, [loaded, selectedId, setHomeModelId])

  // The provider just connected, picked for the next agent (the chip shows it)
  // once the re-read list holds it: picked earlier, the stale-pick effect
  // above would drop it again.
  const [connectedId, setConnectedId] = useState<string | null>(null)
  useEffect(() => {
    if (!connectedId || !providers.some((p) => p.id === connectedId)) return
    setConnectedId(null)
    pickProvider(connectedId)
  }, [connectedId, pickProvider, providers])
  const selectedKeyProblem = selected ? keyProblem(selected, status[selected.id]) : null
  // Home's runtime when it is not This computer (HomeScreen sets the context).
  const runtimeId = useSettingsRuntimeId()
  const openPicker = useCallback(async (opts?: { repair?: boolean }): Promise<string | null> => {
    // The provider sheet sets up This computer's providers; another runtime's are set up in its Settings.
    if (runtimeId && runtimeId !== LOCAL_RUNTIME) {
      requestSettingsRuntime(runtimeId)
      useAppStore.getState().openSettingsAt('providers')
      return null
    }
    const id = await connectProvider('no_provider', null, opts?.repair ? selectedId ?? undefined : undefined)
    // The sheet saved its own copy of the list; read it back.
    await reload()
    if (id) setConnectedId(id)
    return id
  }, [connectProvider, reload, runtimeId, selectedId])

  // The selected one stays listed whatever its state, with what is wrong.
  const usable = providers.filter((p) => p.id === selectedId || isProviderAvailable(p, localModels))
  const selectedReady = !!selected && providerReady(selected, status[selected.id])

  return (
    <Ctx.Provider value={{ providers, usable, loaded, loadFailed: loadFailed && !loaded, reload, status, selectedId, selected, selectedReady, selectedKeyProblem, setHomeProviderId: pickProvider, models: m.models, fetchModels: m.fetchModels, openPicker }}>
      {children}
    </Ctx.Provider>
  )
}

export function useHomeProviders(): HomeProviders {
  const v = useContext(Ctx)
  if (!v) throw new Error('useHomeProviders outside HomeProvidersProvider')
  return v
}
