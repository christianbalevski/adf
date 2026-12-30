import { useCallback, useEffect, useRef, useState } from 'react'
import { useAppStore } from '../../stores/app.store'
import { useDocumentStore } from '../../stores/document.store'
import { agentNameOf } from '../../stores/failure-notices.store'
import { useAgentStore } from '../../stores/agent.store'
import { changeAgentConfig } from '../../utils/edit-conflict'
import type { AgentConfig } from '../../../shared/types/adf-v02.types'
import { useProviderManager } from '../providers/useProviderManager'
import { useOwnedProviderList } from '../providers/useOwnedProviderList'
import { ProviderModal } from '../providers/ProviderModal'
import { isLocalProvider, settledDefaultId } from '../providers/local-provider'

/**
 * Provider at the moment of need. Mounted once in AppShell; opens whenever a
 * start is parked on `providerSetupRequest`. It is the Settings → Providers
 * modal, the same picker and form, driven by the same manager hook, over a
 * copy of the providers list that this dialog persists itself.
 *
 * Done (only enabled once the provider has a key or a sign-in and a default
 * model) points the blocked agent at the new provider and resolves with its
 * id, so the start retries. Home asks with 'no_provider' and no agent: Done
 * then only hands the id back. Escape, X, or dismissing the picker resolves
 * null and removes the provider added
 * during this request: nothing half-configured is left in Settings, and
 * nothing pretends to be connected. The key lives in app settings, never in
 * the agent file.
 */
export function ProviderSetupDialog() {
  const request = useAppStore((s) => s.providerSetupRequest)
  const resolveProviderSetup = useAppStore((s) => s.resolveProviderSetup)
  const filePath = useDocumentStore((s) => s.filePath)
  const agentName = filePath ? agentNameOf(filePath) : undefined
  const agentProvider = useAgentStore((s) => s.config?.model?.provider)

  const list = useOwnedProviderList()
  const { providers, setProviders, defaultProviderId, setDefaultProviderId, load, flushSave, saveFailure } = list
  const [error, setError] = useState<string | null>(null)
  const addedIdRef = useRef<string | null>(null)

  const m = useProviderManager({ providers, setProviders, defaultProviderId, setDefaultProviderId, flushSave, saveFailure })
  const { openPicker, openRow, closeModal, pick, remove } = m

  // Fresh sheet for every request: read the current list, then open the picker,
  // or the form of the provider the request names (its key is not there).
  useEffect(() => {
    if (!request) return
    let cancelled = false
    addedIdRef.current = null
    setError(null)
    load().then(() => { if (!cancelled) { if (request.providerId) openRow(request.providerId); else openPicker() } })
      .catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)) })
    return () => { cancelled = true }
  }, [request, load, openPicker, openRow])

  const onPick = useCallback((entry: Parameters<typeof pick>[0]) => {
    void pick(entry).then((id) => { addedIdRef.current = id })
  }, [pick])

  /** Escape, X, backdrop: the request is cancelled and the provider added here is taken back. */
  const cancel = useCallback(async () => {
    const added = addedIdRef.current
    if (added) {
      remove(added, false)
      addedIdRef.current = null
      // `remove` updates state; persist the post-removal list directly so the
      // rollback does not depend on a debounce that unmounting may cancel.
      const rest = providers.filter((p) => p.id !== added)
      const nextDefault = defaultProviderId === added ? settledDefaultId(rest, undefined) : defaultProviderId
      try { await window.adfApi.setSettings({ providers: rest, defaultProviderId: nextDefault ?? '' }) } catch { /* the list is re-read next time */ }
    } else {
      closeModal()
    }
    resolveProviderSetup(null)
  }, [closeModal, defaultProviderId, providers, remove, resolveProviderSetup])

  /** Done: the provider is saved; point the blocked agent at it and let the start retry. */
  const done = useCallback(async (picked?: string) => {
    const provider = m.editing
    if (!provider) { await cancel(); return }
    const model = (picked ?? provider.defaultModel ?? '').trim()
    if (!model) { setError('Pick a model first.'); return }
    setError(null)
    try {
      await flushSave()
      const foreground = useDocumentStore.getState().filePath
      const target = request?.filePath
      if (target && target === foreground) {
        // W3-F: over the config's revision; the store takes the saved config and revision.
        await changeAgentConfig<AgentConfig>((config) => ({ ...config, model: { ...config.model, provider: provider.id, model_id: model } }))
      } else if (target) {
        const r = await window.adfApi.setAgentModelForFile(target, { provider: provider.id, model_id: model })
        if (!r.success) { setError(r.error ?? 'Could not update the agent'); return }
      }
      addedIdRef.current = null
      closeModal()
      resolveProviderSetup(provider.id)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [cancel, closeModal, flushSave, m.editing, request?.filePath, resolveProviderSetup])

  if (!request) return null

  const local = providers.find(isLocalProvider)
  const forNewAgent = request.reason === 'no_provider'
  const who = forNewAgent ? 'The new agent' : agentName ?? 'This agent'
  const foreground = useDocumentStore.getState().filePath
  const fresh = forNewAgent || (request.filePath === foreground && !agentProvider)
  const reason = forNewAgent
    ? 'Agents need a model to run.'
    : fresh
    ? `${who} needs a model to run.`
    : request.reason === 'provider_unconfigured'
      ? `${who}'s provider has no API key on this computer.`
      : `${who}'s model names a provider that is not configured on this computer.`

  return (
    <ProviderModal
      {...m.modalProps}
      open={m.modalOpen}
      onClose={() => { void cancel() }}
      onPick={onPick}
      onDone={(model) => { void done(model) }}
      onPickLocal={local ? () => openRow(local.id) : undefined}
      requireDefaultModel={forNewAgent ? 'New agents start on this model.' : `Becomes ${who}'s model.`}
      intro={
        <>
          {reason}{m.editing && isLocalProvider(m.editing) ? '' : ' Credentials are stored in app settings, not in the agent file.'}
          {error && <span className="block pt-1 text-[var(--adf-ui-danger)]">{error}</span>}
        </>
      }
    />
  )
}
