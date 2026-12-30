import { useCallback, useEffect, useRef, useState } from 'react'
import type { ProviderConfig } from '../../../shared/types/ipc.types'
import { catalogEntryForProvider, isSubscriptionType, nextProviderName, type ProviderCatalogEntry } from '../../../shared/constants/provider-catalog'
import type { ModelListState, SubscriptionAuthState } from './ProviderModal'
import { generateProviderId, type ProviderTestStatus } from './provider-status'
import { countOverrides } from './override-utils'
import { rebaseProviderList, type ProviderSaveFailure } from './provider-save'
import { recommendedModel, storedKeyProblem } from './provider-ready'
import { addedProviders, settledDefaultId } from './local-provider'
import type { ClaudeAuthStatusView } from '../../../preload/api'
import { useSettingsApi } from '../settings/settings-runtime'
import { invalidateProviderModels } from '../../hooks/useProviderModels'

export interface ProviderManagerInput {
  providers: ProviderConfig[]
  setProviders: React.Dispatch<React.SetStateAction<ProviderConfig[]>>
  defaultProviderId: string | undefined
  setDefaultProviderId: (id: string | undefined) => void
  /**
   * Persist pending settings now (callers debounce saves) so Test / Fetch
   * models see fresh values. Resolves once the write has landed.
   */
  flushSave: () => Promise<void> | void
  /** The last save the store refused (null: saved), shown on the rows and in the form. */
  saveFailure?: ProviderSaveFailure | null
}

/**
 * Everything behind the provider modal that is not layout: connection
 * tests, model lists, subscription sign-ins, carrier counts, and the
 * add/update/remove mutations. Settings → Providers and the at-need sheet
 * both drive the same ProviderModal with this, so a provider connected
 * from either place is the same provider.
 */
export function useProviderManager({ providers, setProviders, defaultProviderId, setDefaultProviderId, flushSave, saveFailure }: ProviderManagerInput) {
  // The runtime the Settings picker shows (multi-runtime.md §6.3); api outside Settings.
  const api = useSettingsApi()
  const providersRef = useRef(providers)
  providersRef.current = providers

  const [status, setStatus] = useState<Record<string, ProviderTestStatus>>({})
  const [models, setModels] = useState<Record<string, ModelListState>>({})
  /** Agents whose .adf carries a copy of this provider (with or without its own key). */
  const [carrierCounts, setCarrierCounts] = useState<Record<string, number>>({})
  const [modalOpen, setModalOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)

  // --- Connection tests -----------------------------------------------------
  const runTest = useCallback(async (id: string, force: boolean): Promise<ProviderTestStatus> => {
    setStatus((s) => ({ ...s, [id]: 'testing' }))
    let next: ProviderTestStatus
    try {
      next = (await api?.testProvider(id, force))?.status ?? 'unknown'
    } catch {
      next = 'failed'
    }
    setStatus((s) => ({ ...s, [id]: next }))
    // The stored key was not there: ask whether it is now (the keychain was unlocked).
    const row = providersRef.current.find((p) => p.id === id)
    if (force && row && storedKeyProblem(row)) {
      const fresh = await api?.getSettings().then((s) => s.providers?.find((p) => p.id === id)).catch(() => undefined)
      if (fresh && fresh.apiKeyStatus !== row.apiKeyStatus) {
        setProviders((prev) => prev.map((p) => (p.id === id && storedKeyProblem(p) ? { ...p, apiKey: fresh.apiKey, apiKeyStatus: fresh.apiKeyStatus } : p)))
      }
    }
    return next
  }, [api, setProviders])

  // Cached (non-forced) test per row on first sight; the modal's Test forces.
  useEffect(() => {
    for (const p of providers) {
      if (status[p.id] === undefined) void runTest(p.id, false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providers])

  // --- Carrier counts (row chips) ---------------------------------------------
  // The scan returns every agent whose .adf carries this provider in its config,
  // keyed or not — and Studio copies the default provider into every agent it
  // creates. So this is a "carries a copy" count, not an "overrides" count.
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      const next: Record<string, number> = {}
      for (const p of providers) {
        if (isSubscriptionType(p.type)) continue
        try {
          const r = await api?.listProviderCredentialFiles({ providerId: p.id })
          next[p.id] = countOverrides(r?.files ?? [], p)
        } catch {
          next[p.id] = 0
        }
      }
      if (!cancelled) setCarrierCounts(next)
    })()
    return () => { cancelled = true }
    // Re-count when the set of provider ids changes, not on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providers.map((p) => p.id).join('|')])

  const update = useCallback((id: string, patch: Partial<ProviderConfig>) =>
    setProviders((prev) => prev.map((p) => (p.id === id ? { ...p, ...patch } : p))), [setProviders])

  // --- Models ------------------------------------------------------------------
  const modelsRef = useRef(models)
  modelsRef.current = models
  /**
   * Ask main for one provider's models. `preselect` (the provider form): a
   * provider with no default model gets the recommended one from the list,
   * shown in the form's model field. `refresh` skips the runtime's cached
   * list and has the agent pickers fetch again; the list on screen stays
   * until the new one arrives, and stays if the refresh fails.
   */
  const fetchModels = useCallback(async (id: string, opts: { preselect?: boolean; refresh?: boolean } = {}) => {
    if (modelsRef.current[id]?.loading) return
    const keep = opts.refresh ? modelsRef.current[id]?.models ?? [] : []
    setModels((m) => ({ ...m, [id]: { models: keep, loading: true } }))
    try {
      // main reads the provider back from settings, so the write has to land first.
      await flushSave()
      const result = await api?.listModels(id, undefined, opts.refresh ? { refresh: true } : undefined)
      if (opts.refresh) invalidateProviderModels()
      const list = [...(result?.models ?? [])].sort((a, b) => a.localeCompare(b))
      setModels((m) => ({ ...m, [id]: { models: list, error: result?.error } }))
      const p = providersRef.current.find((x) => x.id === id)
      if (opts.preselect && p && !(p.defaultModel ?? '').trim()) {
        const pick = recommendedModel(catalogEntryForProvider(p), list)
        if (pick) update(id, { defaultModel: pick })
      }
    } catch (err) {
      setModels((m) => ({ ...m, [id]: { models: keep, error: String(err) } }))
    }
  }, [flushSave, update])

  /**
   * A key was entered (pasted, or the field left): save it, test it, and on
   * a pass list the models with one preselected. The form shows each step.
   */
  const checkKey = useCallback(async (id: string) => {
    await flushSave()
    const result = await runTest(id, true)
    if (result === 'ok') await fetchModels(id, { preselect: true })
  }, [fetchModels, flushSave, runTest])

  // --- Subscription auth ---------------------------------------------------------
  const [chatgptAuth, setChatgptAuth] = useState<{ authenticated: boolean; email?: string }>({ authenticated: false })
  const [chatgptLoading, setChatgptLoading] = useState(false)
  /** Why the last sign-in failed, shown under the button; a status refresh does not clear it. */
  const [chatgptError, setChatgptError] = useState<string | undefined>()
  const [grokError, setGrokError] = useState<string | undefined>()
  const [grokAuth, setGrokAuth] = useState<{ authenticated: boolean; email?: string; flowError?: string }>({ authenticated: false })
  const [grokLoading, setGrokLoading] = useState(false)
  const [grokDevice, setGrokDevice] = useState<{ userCode: string; verificationUri: string } | null>(null)

  const refreshChatgpt = useCallback(() => { api?.chatgptAuthStatus().then(setChatgptAuth).catch(() => {}) }, [])
  const refreshGrok = useCallback(() => { api?.grokAuthStatus().then(setGrokAuth).catch(() => {}) }, [])
  const [claudeAuth, setClaudeAuth] = useState<ClaudeAuthStatusView>({ authenticated: false, installed: true })
  const [claudeLoading, setClaudeLoading] = useState(false)
  const [claudeInstalling, setClaudeInstalling] = useState(false)
  const [claudeInstallError, setClaudeInstallError] = useState<string | undefined>()
  const [claudeError, setClaudeError] = useState<string | undefined>()
  const refreshClaude = useCallback((recheck = false) => {
    api?.claudeAuthStatus(recheck).then(setClaudeAuth).catch(() => {})
  }, [])

  const chatgpt: SubscriptionAuthState = {
    ...chatgptAuth,
    flowError: chatgptError,
    loading: chatgptLoading,
    signIn: async () => {
      setChatgptLoading(true)
      setChatgptError(undefined)
      try {
        const result = await api?.chatgptAuthStart()
        if (result && !result.success) {
          console.warn('[ChatGPT Auth]', result.error)
          setChatgptError(result.error || 'Sign-in failed.')
        }
        refreshChatgpt()
      } catch (err) {
        console.warn('[ChatGPT Auth]', err)
        setChatgptError(err instanceof Error ? err.message : String(err))
      } finally {
        setChatgptLoading(false)
      }
    },
    signOut: async () => { await api?.chatgptAuthLogout(); refreshChatgpt() },
  }

  const grok: SubscriptionAuthState = {
    ...grokAuth,
    flowError: grokError ?? grokAuth.flowError,
    loading: grokLoading,
    device: grokDevice,
    signIn: async () => {
      setGrokLoading(true)
      setGrokError(undefined)
      try {
        const result = await api?.grokAuthStart()
        if (result?.success && result.userCode && result.verificationUri) {
          setGrokDevice({ userCode: result.userCode, verificationUri: result.verificationUri })
        } else if (result && !result.success) {
          setGrokError(result.error || 'Sign-in failed.')
        }
      } catch (err) {
        console.warn('[Grok Auth]', err)
        setGrokError(err instanceof Error ? err.message : String(err))
      } finally {
        setGrokLoading(false)
      }
    },
    signOut: async () => { await api?.grokAuthLogout(); setGrokDevice(null); refreshGrok() },
  }

  const claudeSignIn = async () => {
    setClaudeLoading(true)
    setClaudeError(undefined)
    try {
      const result = await api?.claudeAuthStart()
      if (result && !result.success) setClaudeError(result.error)
    } catch (err) {
      setClaudeError(String(err))
    } finally {
      setClaudeLoading(false)
      refreshClaude()
    }
  }

  const claude: SubscriptionAuthState = {
    ...claudeAuth,
    flowError: claudeError ?? claudeAuth.flowError,
    loading: claudeLoading,
    installing: claudeInstalling,
    installError: claudeInstallError,
    signOutHint: 'Also signs out Claude Code on this computer.',
    signIn: claudeSignIn,
    // Install (or update) Claude Code, then go straight on to sign-in.
    install: async () => {
      setClaudeInstalling(true)
      setClaudeInstallError(undefined)
      try {
        const result = await api?.claudeCodeInstall()
        if (!result?.success || !result.status) {
          setClaudeInstallError(result?.error ?? 'Claude Code could not be installed.')
          refreshClaude(true)
          return
        }
        setClaudeAuth(result.status)
        if (result.status.installed && !result.status.updateRequired && !result.status.authenticated) await claudeSignIn()
      } catch (err) {
        setClaudeInstallError(String(err))
      } finally {
        setClaudeInstalling(false)
      }
    },
    signOut: async () => {
      const result = await api?.claudeAuthLogout()
      setClaudeError(result && !result.success ? result.error : undefined)
      refreshClaude()
    },
    submitCode: async (code: string) => {
      const result = await api?.claudeAuthSubmitCode(code)
      setClaudeError(result && !result.success ? result.error : undefined)
      refreshClaude()
    },
    cancel: async () => {
      await api?.claudeAuthCancel()
      setClaudeError(undefined)
      refreshClaude()
    },
    recheck: () => refreshClaude(true),
  }

  // Poll while Claude Code's sign-in is waiting on the browser.
  useEffect(() => {
    if (!claudeAuth.flowPending) return
    const timer = setInterval(() => refreshClaude(), 2500)
    return () => clearInterval(timer)
  }, [claudeAuth.flowPending, refreshClaude])

  // A sign-in state changed: re-test that subscription's rows so their status
  // follows (a row tested before sign-in says "Not configured" until then).
  const signedIn = `${chatgptAuth.authenticated}|${grokAuth.authenticated}|${claudeAuth.authenticated}`
  const prevSignedIn = useRef({ 'chatgpt-subscription': chatgptAuth.authenticated, 'grok-subscription': grokAuth.authenticated, 'claude-subscription': claudeAuth.authenticated })
  useEffect(() => {
    const now = { 'chatgpt-subscription': chatgptAuth.authenticated, 'grok-subscription': grokAuth.authenticated, 'claude-subscription': claudeAuth.authenticated }
    const changed = (Object.keys(now) as (keyof typeof now)[]).filter((type) => now[type] !== prevSignedIn.current[type])
    prevSignedIn.current = now
    for (const p of providersRef.current) {
      if ((changed as string[]).includes(p.type)) void runTest(p.id, true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signedIn, runTest])

  // Poll while a Grok device-code flow is pending.
  useEffect(() => {
    if (!grokDevice) return
    const timer = setInterval(() => {
      api?.grokAuthStatus().then((s) => {
        setGrokAuth(s)
        if (s.authenticated || s.flowError || s.flowPending === false) setGrokDevice(null)
      }).catch(() => {})
    }, 3000)
    return () => clearInterval(timer)
  }, [grokDevice])

  // Opening a subscription provider refreshes its auth and lists its models.
  const editing = editingId ? providers.find((p) => p.id === editingId) ?? null : null
  useEffect(() => {
    if (!editing) return
    if (editing.type === 'chatgpt-subscription') { refreshChatgpt(); if (!models[editing.id]?.models?.length) void fetchModels(editing.id, { preselect: true }) }
    if (editing.type === 'grok-subscription') { refreshGrok(); if (!models[editing.id]?.models?.length) void fetchModels(editing.id, { preselect: true }) }
    if (editing.type === 'claude-subscription') { refreshClaude(); if (!models[editing.id]?.models?.length) void fetchModels(editing.id, { preselect: true }) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingId])

  // A sign-in that just landed: list the open subscription's models (one
  // preselected) when the list asked for before sign-in came back empty.
  const editingSignedIn = editing?.type === 'chatgpt-subscription' ? chatgptAuth.authenticated
    : editing?.type === 'grok-subscription' ? grokAuth.authenticated
    : editing?.type === 'claude-subscription' ? claudeAuth.authenticated
    : false
  useEffect(() => {
    if (!editing || !editingSignedIn || models[editing.id]?.models?.length || models[editing.id]?.loading) return
    void fetchModels(editing.id, { preselect: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingId, editingSignedIn])

  // --- Mutations -------------------------------------------------------------------
  /** Add a provider from the catalog, persist it, and open its form. Returns the new id. */
  const pick = useCallback(async (entry: ProviderCatalogEntry): Promise<string> => {
    const current = providersRef.current
    const created: ProviderConfig = {
      id: generateProviderId(),
      type: entry.type,
      preset: entry.key,
      name: nextProviderName(entry.label, current),
      baseUrl: entry.baseUrl ?? '',
      apiKey: '',
      defaultModel: '',
      params: [],
    }
    const next = [...current, created]
    // The first one added is the default, unless the owner chose the built-in local provider.
    const first = addedProviders(current).length === 0 && !defaultProviderId
    const nextDefault = first ? created.id : defaultProviderId
    // Claim the row's status before the list re-renders: the first-sight test
    // effect skips ids it already has a status for, so it can't race the save
    // below and pin a bogus result on a provider main hasn't seen yet. A fresh
    // provider has no key and no session — "Not configured" is the truth.
    setStatus((s) => ({ ...s, [created.id]: 'unconfigured' }))
    setProviders(next)
    if (first) setDefaultProviderId(created.id)
    // Persist before opening the form. A debounced save can't be relied on
    // here: the form's open effect immediately asks main for models, and
    // main reads providers from settings on disk, not from renderer state.
    try {
      // Onto the list stored now: another window's change is kept (agent windows).
      const s = await api?.getSettings()
      const merged = rebaseProviderList({ providers: current, defaultProviderId }, { providers: next, defaultProviderId: nextDefault }, { providers: s?.providers ?? current, defaultProviderId: s ? s.defaultProviderId || undefined : defaultProviderId })
      await api?.setSettings({ providers: merged.providers, defaultProviderId: merged.defaultProviderId ?? '' })
    } catch {
      // The caller's debounced save still lands a moment later.
    }
    setEditingId(created.id)
    // Now that main can see it, get its real status (subscription tiles report
    // an existing session as connected).
    void runTest(created.id, false)
    return created.id
  }, [defaultProviderId, runTest, setDefaultProviderId, setProviders])

  const remove = useCallback((id: string, confirm = true) => {
    const p = providersRef.current.find((x) => x.id === id)
    if (confirm && !window.confirm(`Remove ${p?.name || 'this provider'}? Agents that carry their own copy keep working; agents using the app default will need another provider.`)) return false
    const next = providersRef.current.filter((x) => x.id !== id)
    setProviders(next)
    if (defaultProviderId === id) setDefaultProviderId(settledDefaultId(next, undefined))
    setModalOpen(false)
    setEditingId(null)
    return true
  }, [defaultProviderId, setDefaultProviderId, setProviders])

  const openRow = useCallback((id: string) => { setEditingId(id); setModalOpen(true) }, [])
  const openPicker = useCallback(() => { setEditingId(null); setModalOpen(true) }, [])
  const closeModal = useCallback(() => { setModalOpen(false); setEditingId(null) }, [])
  const setCarrierCount = useCallback((id: string, count: number) => setCarrierCounts((c) => ({ ...c, [id]: count })), [])

  /** Props for `<ProviderModal>`; the caller may override `onClose` and add `onDone`, `intro`, `requireDefaultModel`. */
  const modalProps = {
    open: modalOpen,
    onClose: closeModal,
    provider: editing,
    isDefault: !!editing && editing.id === defaultProviderId,
    status: editing ? status[editing.id] : undefined,
    saveError: editing ? saveFailure?.rows[editing.id] ?? saveFailure?.panel ?? undefined : undefined,
    onPick: (entry: ProviderCatalogEntry) => { void pick(entry) },
    onUpdate: (patch: Partial<ProviderConfig>) => { if (editing) update(editing.id, patch) },
    onRemove: () => { if (editing) remove(editing.id) },
    onMakeDefault: () => { if (editing) setDefaultProviderId(editing.id) },
    onTest: () => { if (editing) void (async () => { await flushSave(); await runTest(editing.id, true) })() },
    models: editing ? models[editing.id] : undefined,
    onFetchModels: () => { if (editing) void fetchModels(editing.id, { preselect: true }) },
    onRefreshModels: () => { if (editing) void fetchModels(editing.id, { refresh: true }) },
    onKeyEntered: () => { if (editing) void checkKey(editing.id) },
    chatgpt,
    grok,
    claude,
    onCarrierCountChange: (count: number) => { if (editing) setCarrierCount(editing.id, count) },
  }

  return {
    status,
    models,
    carrierCounts,
    modalOpen,
    editingId,
    editing,
    runTest,
    fetchModels,
    checkKey,
    chatgpt,
    grok,
    claude,
    pick,
    update,
    remove,
    openRow,
    openPicker,
    closeModal,
    setCarrierCount,
    modalProps,
  }
}
