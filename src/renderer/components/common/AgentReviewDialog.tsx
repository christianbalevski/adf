import { useState, useCallback, useEffect, useRef, useMemo, type RefObject } from 'react'
import { Dialog } from './Dialog'
import { useAppStore } from '../../stores/app.store'
import { useDocumentStore } from '../../stores/document.store'
import { useTrackedDirsStore } from '../../stores/tracked-dirs.store'
import { useAdfFile } from '../../hooks/useAdfFile'
import { startForegroundAgent } from '../../utils/start-agent'
import { migrateOpenTabs } from '../../utils/editor-tab-persistence'
import { OrbitalAvatar, useAgentAvatarMode } from '../orbital/OrbitalAvatar'
import { agentAvatarEmoji } from '../orbital/agent-avatar'
import type { AgentConfigSummary, ProviderKeyStatus, ReviewIdentitySummary } from '../../../shared/types/ipc.types'
import { hostCommands, mcpServerNote, mcpServerPlace } from '../../../shared/utils/review-mcp'
import { summarizeNetwork } from '../../../shared/utils/agent-network'
import { claimCredentialsEffect, claimEffect, shownSummary, shownText } from '../../../shared/utils/review-text'
import { Button, Select, TextInput } from '../ui'
import { appProviderLabel } from '../agent/AgentProviders'
import { keyProblem, keyProblemText } from '../providers/provider-ready'
import { apiFor, openApi, openSliceRuntime } from '../../utils/runtime-api'
import { choiceResetText, limitedAccessChoice } from '../../../shared/utils/limited-access'
import { AuthorizedCode, LimitedAccessChoice } from './LimitedAccess'
import { firstClick } from '../../utils/first-click'
import { agentFileMoved } from '../../utils/agent-file-moved'
import type { RuntimeId } from '../../../shared/runtime-tag'
import { availableProviders } from '../../../shared/local-models/provider-availability'
import { LOCAL_MODELS_SETTINGS_KEY } from '../../../shared/types/local-models.types'

const TIER_STYLES = {
  shared: {
    badge: 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400',
    label: 'Shared',
    description: 'Runs in shared container with other agents',
  },
  isolated: {
    badge: 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-400',
    label: 'Isolated',
    description: 'Runs in its own isolated container',
  },
  host: {
    badge: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400',
    label: 'Host Access',
    description: 'Can run processes on your host machine',
  },
} as const

const SCENARIO_STYLES: Record<ReviewIdentitySummary['scenario'], { badge: string; label: string; monogram: string }> = {
  mine: {
    badge: 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400',
    label: 'Yours',
    monogram: 'from-green-400 to-emerald-600',
  },
  recognized: {
    badge: 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400',
    label: 'Yours · another install',
    monogram: 'from-blue-400 to-indigo-600',
  },
  foreign: {
    badge: 'bg-violet-100 text-violet-700 dark:bg-violet-900/30 dark:text-violet-400',
    label: 'From another owner',
    monogram: 'from-violet-400 to-blue-600',
  },
  unclaimed: {
    badge: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400',
    label: 'No identity',
    monogram: 'from-amber-400 to-orange-500',
  },
}

type ModelChoice = { provider: string; model_id: string }

function Monogram({ name, icon, seed, scenario, size }: { name: string; icon?: string; seed?: string | null; scenario: ReviewIdentitySummary['scenario']; size: 'sm' | 'lg' }) {
  const emoji = useAgentAvatarMode() === 'emoji'
  // The agent's orbital from its DID; the letter initial only when it has none.
  if (seed && !emoji) return <OrbitalAvatar seed={seed} size={size === 'lg' ? 56 : 32} />
  // Emoji mode: configured emoji, else the pool pick from the DID, else the initial.
  const glyph = (emoji ? agentAvatarEmoji(icon, seed) : null) || (name || '?').charAt(0).toUpperCase()
  const dims = size === 'lg' ? 'w-14 h-14 text-2xl' : 'w-8 h-8 text-sm'
  return (
    <div className={`${dims} shrink-0 rounded-full bg-gradient-to-br ${SCENARIO_STYLES[scenario].monogram} flex items-center justify-center text-white font-semibold select-none`}>
      {glyph}
    </div>
  )
}

function CapabilityRow({ label, value, amber }: { label: string; value: string; amber?: boolean }) {
  if (!value) return null
  return (
    <div className="flex items-start gap-3 py-1.5">
      <span className="text-[11px] text-neutral-500 dark:text-neutral-400 w-20 shrink-0 text-right">
        {amber && <span className="text-amber-500 mr-1">!</span>}
        {label}
      </span>
      <span className={`text-[11px] flex-1 ${amber ? 'text-amber-700 dark:text-amber-400' : 'text-neutral-700 dark:text-neutral-300'}`}>
        {value}
      </span>
    </div>
  )
}

type PickerProvider = { id: string; name: string; label: string; defaultModel?: string; keyProblem: ProviderKeyStatus | null; fromFile?: true }

/** The configured providers, then those the reviewed file brings that settings do not list yet. */
export function withFileProviders(configured: PickerProvider[], fromFile: NonNullable<AgentConfigSummary['provider']>['fromFile'] = []): PickerProvider[] {
  return [...configured, ...fromFile.filter((f) => !configured.some((p) => p.id === f.id)).map((p) => ({
    id: p.id, name: p.name || p.id, label: p.name || p.baseUrl || p.id, defaultModel: p.defaultModel, keyProblem: null, fromFile: true as const,
  }))]
}

/**
 * Providers configured in app settings, then those the reviewed file brings
 * (`fromFile`, which settings list once the review is accepted); null until settings answer. Two
 * places need the count, not just the picker: with no provider at all there
 * is nothing to pick between, and the review has to say what happens instead.
 */
function useConfiguredProviders(provider: AgentConfigSummary['provider']): PickerProvider[] | null {
  const [providers, setProviders] = useState<PickerProvider[] | null>(null)
  useEffect(() => {
    let cancelled = false
    openApi().getSettings()
      .then((s) => {
        if (cancelled) return
        setProviders(availableProviders(s?.providers ?? [], (s as Record<string, unknown> | undefined)?.[LOCAL_MODELS_SETTINGS_KEY]).map((p) => ({ id: p.id, name: p.name || p.id, label: appProviderLabel(p), defaultModel: p.defaultModel, keyProblem: keyProblem(p, undefined) })))
      })
      .catch(() => { if (!cancelled) setProviders([]) })
    return () => { cancelled = true }
  }, [])
  const fromFile = provider?.fromFile
  return useMemo(() => providers && withFileProviders(providers, fromFile), [providers, fromFile])
}

/** Text from the reviewed file, set apart from ADF's own wording. */
function FileText({ text, shortenedFrom }: { text: string; shortenedFrom?: number }) {
  return (
    <>
      <code className="font-mono break-all rounded border border-[var(--adf-ui-border)] bg-neutral-100 dark:bg-neutral-800 px-1">{text}</code>
      {shortenedFrom !== undefined && <span className="italic"> shortened, {shortenedFrom} characters</span>}
    </>
  )
}

export function ReviewContent({ summary: raw }: { summary: AgentConfigSummary }) {
  const summary = shownSummary(raw)
  const providers = useConfiguredProviders(raw.provider)
  const tier = TIER_STYLES[summary.computeTier]
  const computeTargets = summary.computeTargets
  const identity = summary.identity
  const scenario = SCENARIO_STYLES[identity.scenario]

  // Tools summary
  const enabledTools = summary.tools.filter((t) => t.enabled)
  const notableTools = enabledTools.filter((t) => t.notable)
  const toolsSummary = notableTools.length > 0
    ? `${enabledTools.length} enabled — ${notableTools.map((t) => t.name).join(', ')}`
    : `${enabledTools.length} enabled`

  // MCP summary
  // Surface each server's boundary at adoption time: host = runs on this
  // machine with the user's access, driven by the agent.
  const mcpSummary = summary.mcpServers.length > 0
    ? summary.mcpServers.map((s) => `${s.name} (${mcpServerNote(s)})`).join(', ')
    : ''

  const commands = hostCommands(summary)

  // Triggers summary
  const activeTriggers = summary.triggers.filter((t) => t.enabled)
  const triggersSummary = activeTriggers.length > 0
    ? activeTriggers.map((t) => t.type).join(', ')
    : ''

  // Messaging summary
  const messagingSummary = summary.messaging.mode

  // Provider: which credentials the agent's model resolves to here. With no
  // provider configured at all there is nothing to fix on this screen, so the
  // line says what happens next instead of naming a missing key.
  const provider = summary.provider
  const providerGap = provider?.status === 'unchecked'
    ? ' — not checked (provider checks are off in Settings)'
    : provider?.status === 'offline'
      ? ' — no response from server'
    : providers && providers.length === 0
      ? ' — connect a provider when you run it'
      : ' — no API key on this computer'
  // A file may name a model with no provider at all (registry agents do):
  // say so plainly instead of printing an empty id.
  const configuredLabel = provider
    ? shownText([provider.configuredId || 'no provider set', provider.modelId].filter(Boolean).join(' · '))
    : ''
  const providerSummary = provider
    ? `${configuredLabel}${provider.status !== 'ok' ? providerGap : ''}`
    : ''

  // Network: WS connections
  const wsCount = summary.network.wsConnections.length
  const wsSummary = wsCount > 0
    ? `${wsCount} outbound: ${summary.network.wsConnections.map((ws) => ws.did ?? ws.url).join(', ')}`
    : ''

  // Network: Adapters
  const adaptersSummary = summary.network.adapters.length > 0
    ? summary.network.adapters.join(', ')
    : ''

  // Network: Serving
  const servingSummary = summary.network.serving
    ? `${summary.network.serving.routeCount} API route${summary.network.serving.routeCount > 1 ? 's' : ''}`
    : ''

  // Autostart
  const autostartSummary = summary.autostart
    ? (wsCount > 0 || summary.network.adapters.length > 0)
      ? 'Yes — connects on boot'
      : 'Yes'
    : ''

  const limitSummary = summary.network.limit ? summarizeNetwork(summary.network.limit) : ''

  const hasNetwork = limitSummary || wsSummary || adaptersSummary || servingSummary || autostartSummary
  const tableProtectionsSummary = summary.security.tableProtections.length > 0
    ? summary.security.tableProtections
        .map((p) => `${p.table}: ${p.protection === 'append_only' ? 'append-only' : 'authorized only'}`)
        .join(', ')
    : ''

  return (
    <div className="space-y-4">
      {/* Agent identity */}
      <div className="flex items-start gap-3">
        <Monogram name={summary.name} icon={summary.icon} seed={raw.identity.agentDid} scenario={identity.scenario} size="sm" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 mb-0.5">
            <h3 className="text-sm font-medium text-neutral-800 dark:text-neutral-200">
              {summary.name}
            </h3>
            <span className={`inline-flex items-center px-2 py-0.5 text-[10px] font-medium rounded-full ${scenario.badge}`}>
              {scenario.label}
            </span>
          </div>
          {summary.description && (
            <p className="text-[11px] text-neutral-500 dark:text-neutral-400 mb-1">
              {summary.description}
            </p>
          )}
          {identity.fileOwnerDid && !identity.ownerIsYou && (
            <div className="mb-0.5">
              <p className="text-[10px] text-neutral-500 dark:text-neutral-400">From: another owner</p>
              <p className="text-[9px] text-[var(--adf-ui-text-subtle)] font-mono truncate">{identity.fileOwnerDid}</p>
            </div>
          )}
          {identity.agentDid && (
            <p className="text-[10px] text-[var(--adf-ui-text-subtle)] font-mono truncate">
              Agent: {identity.agentDid}
            </p>
          )}
        </div>
      </div>

      {identity.scenario === 'unclaimed' && (
        <p className="rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-warning)]/30 bg-[var(--adf-ui-warning-subtle)] px-3 py-2 text-[11px] text-[var(--adf-ui-warning)]">
          This agent has no identity, so its origin can't be verified — anyone could have
          made it. Review its capabilities before accepting.
        </p>
      )}
      {identity.seedUnavailable && (
        <p className="rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-warning)]/30 bg-[var(--adf-ui-warning-subtle)] px-3 py-2 text-[11px] text-[var(--adf-ui-warning)]">
          This file is yours, but its keys can't be unlocked here — import your seed
          phrase in Settings → Identity to use it on this machine.
        </p>
      )}

      {/* Compute targets; the tier badge is for a daemon that does not list them */}
      {computeTargets ? (
        <div>
          <h4 className="text-[11px] font-semibold text-neutral-500 dark:text-neutral-400 uppercase tracking-wide mb-1">
            Compute
          </h4>
          <ul className="rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-border)] bg-[var(--adf-ui-canvas)] px-3 py-2 space-y-1.5">
            {computeTargets.length === 0 && <li className="text-[11px] text-neutral-500 dark:text-neutral-400">No compute target</li>}
            {computeTargets.map((target, i) => {
              const amber = target.kind === 'host' || (target.kind === 'external' && (target.status === 'available' || target.status === 'unchecked'))
              return (
                <li key={i} className={`text-[11px] break-words ${amber ? 'text-amber-700 dark:text-amber-400' : 'text-neutral-600 dark:text-neutral-400'}`}>
                  {target.nameFromFile
                    ? <FileText text={target.name} shortenedFrom={target.folder === undefined ? target.shortenedFrom : undefined} />
                    : <span className="font-mono">{target.name}</span>}
                  : {target.detail}
                  {target.folder !== undefined && (
                    <div className="mt-0.5 pl-3">Folder in the file: <FileText text={target.folder} shortenedFrom={target.shortenedFrom} /></div>
                  )}
                </li>
              )
            })}
          </ul>
        </div>
      ) : (
        <div className="rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-border)] bg-[var(--adf-ui-canvas)] p-3">
          <div className="flex items-center gap-2 mb-1">
            <span className={`inline-flex items-center px-2 py-0.5 text-[10px] font-medium rounded-full ${tier.badge}`}>
              {tier.label}
            </span>
            <span className="text-[11px] text-neutral-500 dark:text-neutral-400">
              Compute Environment
            </span>
          </div>
          <p className="text-[11px] text-neutral-600 dark:text-neutral-400">
            {tier.description}
          </p>
        </div>
      )}

      {/* Capabilities */}
      <div>
        <h4 className="text-[11px] font-semibold text-neutral-500 dark:text-neutral-400 uppercase tracking-wide mb-1">
          Capabilities
        </h4>
        <div className="rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-border)] bg-[var(--adf-ui-canvas)] px-3 py-1">
          <CapabilityRow label="Tools" value={toolsSummary} amber={notableTools.length > 0} />
          <CapabilityRow label="MCP" value={mcpSummary} amber={summary.mcpServers.some((s) => mcpServerPlace(s) === 'host')} />
          {commands.length > 0 && (
            <div className="py-1.5 text-[11px] break-words text-amber-700 dark:text-amber-400">
              Programs of this file for this computer:
              <ul className="mt-1 space-y-1 pl-3">
                {commands.map((c, i) => <li key={i}>
                  {c.label}: <FileText text={c.text} shortenedFrom={c.shortenedFrom} />
                  {c.facts.map((f, j) => <div key={j} className="pl-3">{f.label}: <FileText text={f.text} shortenedFrom={f.shortenedFrom} /></div>)}
                </li>)}
              </ul>
              {commands.some((c) => [c, ...c.facts].some((f) => f.shortenedFrom !== undefined)) && <p className="mt-1">Review Config shows the shortened texts in full, under MCP Servers and Stream Bindings.</p>}
            </div>
          )}
          <CapabilityRow label="Triggers" value={triggersSummary} />
          {summary.codeExecution && <CapabilityRow label="Code" value="Code execution enabled" amber />}
          <CapabilityRow label="Messaging" value={messagingSummary} />
          <CapabilityRow label="Provider" value={providerSummary} amber={!!provider && provider.status !== 'ok' && provider.status !== 'unchecked'} />
        </div>
      </div>

      <AuthorizedCode files={summary.authorizedFiles} />

      {/* Network */}
      {hasNetwork && (
        <div>
          <h4 className="text-[11px] font-semibold text-neutral-500 dark:text-neutral-400 uppercase tracking-wide mb-1">
            Network
          </h4>
          <div className="rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-border)] bg-[var(--adf-ui-canvas)] px-3 py-1">
            <CapabilityRow label="Limit" value={limitSummary} />
            <CapabilityRow label="WebSocket" value={wsSummary} amber={wsCount > 0} />
            <CapabilityRow label="Channels" value={adaptersSummary} amber={summary.network.adapters.length > 0} />
            <CapabilityRow label="Serving" value={servingSummary} />
            <CapabilityRow label="Autostart" value={autostartSummary} amber={summary.autostart && (wsCount > 0 || summary.network.adapters.length > 0)} />
          </div>
        </div>
      )}

      {/* Security */}
      {tableProtectionsSummary && (
        <div>
          <h4 className="text-[11px] font-semibold text-neutral-500 dark:text-neutral-400 uppercase tracking-wide mb-1">
            Security
          </h4>
          <div className="rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-warning)]/30 bg-[var(--adf-ui-warning-subtle)] px-3 py-1">
            <CapabilityRow label="Tables" value={tableProtectionsSummary} amber />
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * Compact provider + model override for claims arriving on a computer where
 * the agent's configured provider has no usable credentials. Optional —
 * leaving the provider select on its first option keeps the agent's
 * configured model. Rendered only when there is a provider to choose.
 */
function ModelPicker({ configuredLabel, providers, selected, onSelect }: {
  configuredLabel: string
  providers: PickerProvider[]
  selected: ModelChoice | null
  onSelect: (m: ModelChoice | null) => void
}) {
  const [models, setModels] = useState<string[]>([])
  const [modelsError, setModelsError] = useState<string | null>(null)
  const [loadingModels, setLoadingModels] = useState(false)
  const [custom, setCustom] = useState(false)

  const problem = providers.find((p) => p.id === selected?.provider)?.keyProblem

  const pickProvider = useCallback(async (id: string) => {
    if (!id) {
      onSelect(null)
      setModels([])
      setModelsError(null)
      setCustom(false)
      return
    }
    const prov = providers.find((p) => p.id === id)
    onSelect({ provider: id, model_id: prov?.defaultModel ?? '' })
    setLoadingModels(true)
    setModelsError(null)
    setCustom(false)
    try {
      const { models: list, error } = await (prov?.fromFile ? openApi().listModels(id, useDocumentStore.getState().filePath ?? undefined) : openApi().listModels(id))
      setModels(list ?? [])
      if (error) setModelsError(error)
      if (!list?.length) setCustom(true)
    } catch {
      setModels([])
      setCustom(true)
    } finally {
      setLoadingModels(false)
    }
  }, [providers, onSelect])

  return (
    <div className="rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-border)] bg-[var(--adf-ui-canvas)] p-3 space-y-2">
      <div>
        <label className="block text-[11px] text-neutral-500 dark:text-neutral-400 mb-0.5">Provider</label>
        <Select
          aria-label="Provider for this computer"
          value={selected?.provider ?? ''}
          onChange={(e) => pickProvider(e.target.value)}
          className="text-xs"
        >
          <option value="">Keep configured — {configuredLabel}</option>
          {providers.map((p) => (
            <option key={p.id} value={p.id}>{p.label}</option>
          ))}
        </Select>
        {problem && <p role="alert" className="mt-0.5 text-[11px] text-[var(--adf-ui-warning)]">{keyProblemText(problem)} Providers are set up in Settings → Providers.</p>}
      </div>
      {selected && (
        <div>
          <label className="block text-[11px] text-neutral-500 dark:text-neutral-400 mb-0.5">Model</label>
          {loadingModels ? (
            <div className="px-2 py-1.5 text-xs text-[var(--adf-ui-text-subtle)]">Loading models...</div>
          ) : custom ? (
            <div className="flex gap-1">
              <TextInput
                aria-label="Model id"
                type="text"
                value={selected.model_id}
                onChange={(e) => onSelect({ provider: selected.provider, model_id: e.target.value })}
                placeholder="Model id"
                className="flex-1 text-xs"
              />
              {models.length > 0 && (
                <Button
                  variant="ghost"
                  size="compact"
                  className="text-[10px] whitespace-nowrap"
                  onClick={() => setCustom(false)}
                >
                  Pick from list
                </Button>
              )}
            </div>
          ) : (
            <Select
              aria-label="Model"
              value={models.includes(selected.model_id) ? selected.model_id : '__custom__'}
              onChange={(e) => {
                if (e.target.value === '__custom__') {
                  setCustom(true)
                } else {
                  onSelect({ provider: selected.provider, model_id: e.target.value })
                }
              }}
              className="text-xs"
            >
              {models.map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
              <option value="__custom__">Custom...</option>
            </Select>
          )}
          {modelsError && (
            <p className="text-[10px] text-[var(--adf-ui-danger)] mt-0.5">{modelsError}</p>
          )}
        </div>
      )}
    </div>
  )
}

export function ClaimContent({
  summary,
  password,
  setPassword,
  passwordError,
  setPasswordError,
  skipPassword,
  onToggleSkipPassword,
  onSubmit,
  model,
  setModel,
  templateMode = false,
}: {
  summary: AgentConfigSummary
  password: string
  setPassword: (v: string) => void
  passwordError: string | null
  setPasswordError: (v: string | null) => void
  skipPassword: boolean
  onToggleSkipPassword: (skip: boolean) => void
  onSubmit: () => void
  model: ModelChoice | null
  setModel: (m: ModelChoice | null) => void
  /** Claiming a template: no model is chosen here, the composer picks one per agent. */
  templateMode?: boolean
}) {
  const identity = summary.identity
  const showPassword = identity.sharePasswordSet && identity.credentialsLocked
  const provider = summary.provider
  const providers = useConfiguredProviders(provider)
  // What the file says it runs on, as the picker's first option: the
  // provider's name when this computer knows it, its id otherwise. A file
  // may name a model with no provider at all (registry agents do).
  const configuredName = provider?.configuredId
    ? providers?.find((p) => p.id === provider.configuredId)?.name ?? provider.configuredId
    : 'no provider set'
  const configuredLabel = provider
    ? shownText([configuredName, provider.modelId].filter(Boolean).join(' · '))
    : 'nothing set'
  const name = shownText(summary.name)

  return (
    <div className="space-y-4">
      <div className="flex flex-col items-center text-center pt-2 pb-1">
        <Monogram name={name} icon={summary.icon} seed={identity.agentDid} scenario={identity.scenario} size="lg" />
        <h3 className="text-sm font-medium text-neutral-800 dark:text-neutral-200 mt-3">
          Claim {name}
        </h3>
        <p className="text-[11px] text-neutral-500 dark:text-neutral-400 mt-1 max-w-sm">
          {claimEffect(identity, templateMode)}
        </p>
        {!templateMode && summary.willRelocate && (
          <p className="text-[11px] text-[var(--adf-ui-text-subtle)] mt-1">
            It will be saved to {summary.relocateTo ?? 'Documents/adf-agents'}.
          </p>
        )}
      </div>

      {showPassword && (
        <div className="rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-border)] bg-[var(--adf-ui-canvas)] p-3">
          {skipPassword ? (
            <>
              <p className="text-[11px] font-medium text-neutral-700 dark:text-neutral-300 mb-1">
                Claim without password
              </p>
              <p className="text-[11px] text-neutral-500 dark:text-neutral-400 mb-2">
                {claimCredentialsEffect(identity)} Everything else becomes yours now.
              </p>
              <button
                type="button"
                onClick={() => onToggleSkipPassword(false)}
                className="text-[11px] text-[var(--adf-ui-text-muted)] underline hover:text-[var(--adf-ui-text)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--adf-ui-accent)]"
              >
                Enter password
              </button>
            </>
          ) : (
            <>
              <p className="text-[11px] font-medium text-neutral-700 dark:text-neutral-300 mb-1">
                Share password
              </p>
              <p className="text-[11px] text-neutral-500 dark:text-neutral-400 mb-2">
                The password stays with the agent — change or remove it in the Identity panel.
              </p>
              <TextInput
                type="password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value)
                  setPasswordError(null)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    onSubmit()
                  }
                }}
                placeholder="Password"
                autoFocus
                aria-invalid={!!passwordError}
                aria-describedby={passwordError ? 'agent-review-password-error' : undefined}
                className="text-xs"
              />
              {passwordError && (
                <p id="agent-review-password-error" className="mt-1.5 text-[11px] text-[var(--adf-ui-danger)]">{passwordError}</p>
              )}
              <button
                type="button"
                onClick={() => onToggleSkipPassword(true)}
                className="mt-1.5 text-[11px] text-[var(--adf-ui-text-muted)] underline hover:text-[var(--adf-ui-text)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--adf-ui-accent)]"
              >
                Claim without password
              </button>
            </>
          )}
        </div>
      )}

      {!showPassword && identity.filePasswordProtected && (
        <p className="rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-border)] bg-[var(--adf-ui-canvas)] px-3 py-2 text-[11px] text-[var(--adf-ui-text-muted)]">
          Claiming removes the file password.
        </p>
      )}

      {!identity.sharePasswordSet && identity.credentialsLocked && (
        <p className="rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-border)] bg-[var(--adf-ui-canvas)] px-3 py-2 text-[11px] text-[var(--adf-ui-text-muted)]">
          {claimCredentialsEffect(identity)}
        </p>
      )}

      {/* Which provider and model this agent runs on here. Shown whenever
          there is something to pick between; with no provider configured the
          sheet that opens on the first run connects one instead. A template
          picks nothing: the composer's chip decides per agent. */}
      {!templateMode && providers && providers.length > 0 && (
        <ModelPicker
          configuredLabel={configuredLabel}
          providers={providers}
          selected={model}
          onSelect={setModel}
        />
      )}
    </div>
  )
}

/** The runtime that holds the reviewed template. */
const templateApi = (review: { runtimeId?: RuntimeId | null }) => (review.runtimeId ? apiFor(review.runtimeId) : openApi())

/** Show what the reviewed file is now. True when it is not the one shown before. */
export async function refreshShownReview(): Promise<boolean> {
  const shown = useAppStore.getState()
  const template = shown.templateReview
  try {
    const review = await (template ? templateApi(template).checkTemplateReview(template.id) : openApi().checkAgentReview())
    if (!review.needsReview || !review.configSummary || useAppStore.getState().templateReview !== template) return false
    if (template) shown.openTemplateReview(template.id, review.configSummary, template.onDone, template.runtimeId)
    else shown.setAgentReviewDialog(true, review.configSummary)
    return review.configSummary.digest !== (template ? template.summary : shown.agentReviewSummary)?.digest
  } catch {
    return false // keep the summary we have
  }
}

/**
 * `reviewedPathRef`: the file this dialog is reviewing. Captured at open, by
 * the mount site (this code may still be loading then), so accept correlates
 * with the reviewed file even if the user navigates mid-flight (H1), and so
 * tab/draft migration keys off the pre-move path even after main's
 * FILE_RENAMED push already repointed the store (H2).
 */
export function AgentReviewDialog({ reviewedPathRef }: { reviewedPathRef: RefObject<string | null> }) {
  const agentOpen = useAppStore((s) => s.agentReviewDialogOpen)
  const agentSummary = useAppStore((s) => s.agentReviewSummary)
  // Reviewing a template file (Settings > Agent templates, or a send blocked
  // by `template_unreviewed`). While one is set it owns the dialog: the agent
  // file mode stays behind it and comes back when it closes.
  const templateReview = useAppStore((s) => s.templateReview)
  const templateMode = templateReview !== null
  const open = templateMode || agentOpen
  const summary = templateMode ? templateReview.summary : agentSummary
  const setDialog = useAppStore((s) => s.setAgentReviewDialog)
  const expandRightPanelToTab = useAppStore((s) => s.expandRightPanelToTab)
  const { closeFile, loadFileContents } = useAdfFile()
  const [loading, setLoading] = useState(false)
  const [step, setStep] = useState<'review' | 'claim'>('review')
  const [password, setPassword] = useState('')
  const [passwordError, setPasswordError] = useState<string | null>(null)
  const [skipPassword, setSkipPassword] = useState(false)
  const [model, setModel] = useState<ModelChoice | null>(null)
  const [acceptError, setAcceptError] = useState<string | null>(null)
  /** Limited access as the owner chose it; null: as preselected. */
  const [limited, setLimited] = useState<boolean | null>(null)
  const successRef = useRef(false)
  const contentRef = useRef<HTMLDivElement>(null)
  const errorRef = useRef<HTMLParagraphElement>(null)
  /**
   * On the element of a step as it appears. The button that changed the step is
   * gone, or is another one now: the focus goes to the step, from its top.
   * After a failed accept it goes to the reason.
   */
  const showStep = useCallback((el: HTMLDivElement | null) => {
    // Null with the first step: the dialog itself is only being built.
    if (!el || !contentRef.current) return
    if (errorRef.current) { errorRef.current.focus(); return }
    contentRef.current.scrollTop = 0
    // The password field took it already.
    if (document.activeElement?.tagName !== 'INPUT') el.focus({ preventScroll: true })
  }, [])

  // A template is always claimed: accepting it is what makes it usable.
  const needsClaim = templateMode || (summary?.identity.needsClaim ?? false)
  // Share password is required when shown — unless the user takes the explicit
  // "Claim without password" path, which claims with credentials left locked
  // (main keeps the recoverable password slot for later unlock).
  const requiresPassword = (summary?.identity.sharePasswordSet ?? false) && (summary?.identity.credentialsLocked ?? false)

  const resetSteps = useCallback(() => {
    setStep('review')
    setPassword('')
    setPasswordError(null)
    setSkipPassword(false)
    setModel(null)
    setLimited(null)
    setAcceptError(null)
  }, [])

  // A template review opens on its own review step, whatever the last flow left behind.
  const templateReviewId = templateReview?.id ?? null
  useEffect(() => {
    if (templateReviewId) resetSteps()
  }, [templateReviewId, resetSteps])

  /** After a failed accept: the retry starts from what the file is now, and a changed file from its review. */
  const refreshSummary = useCallback(async () => {
    if (!(await refreshShownReview())) return
    setStep('review')
    // Another file than the one the choice was made for.
    setLimited(null)
    const reset = agentSummary && limited !== null ? choiceResetText(agentSummary, limited) : null
    if (reset) setAcceptError((error) => [error, reset].filter(Boolean).join(' '))
  }, [agentSummary, limited])

  /** Same path as every Start control, minus the pre-start review check (we just accepted). */
  const startAgentNow = useCallback(async () => {
    await startForegroundAgent({ skipReviewGate: true })
  }, [])

  const finishAccept = useCallback(async (claim: boolean, startAfter = false) => {
    setLoading(true)
    setAcceptError(null)
    const reviewedPath = reviewedPathRef.current
    const choice = agentSummary ? limitedAccessChoice(agentSummary) : null
    try {
      const result = await openApi().acceptAgentReview({
        digest: agentSummary?.digest,
        claim: claim || undefined,
        expectedPath: reviewedPath ?? '',
        model: model ?? undefined,
        limitAccess: (choice && (limited ?? choice.preselected)) || undefined
      })
      if (!result.success) {
        // Don't touch dialog state if the user already escaped it (L2).
        if (!useAppStore.getState().agentReviewDialogOpen) return
        setAcceptError(result.error || (claim ? 'Claim failed.' : 'Accept failed.'))
        await refreshSummary()
        return
      }
      // Accept may have moved the .adf into the managed default folder. Key
      // migration off the captured pre-move path — main's FILE_RENAMED push
      // usually repoints the store before this promise resolves (H2) — and
      // skip entirely if the user opened a different file meanwhile (H1).
      if (result.movedTo) {
        const docStore = useDocumentStore.getState()
        const current = docStore.filePath
        if (current === reviewedPath || current === result.movedTo) {
          if (reviewedPath && reviewedPath !== result.movedTo) {
            migrateOpenTabs(reviewedPath, result.movedTo)
            agentFileMoved(reviewedPath, result.movedTo, docStore.runtimeId)
          }
        }
      }
      if (result.moveError) {
        console.warn('[AgentReviewDialog] File move after accept failed:', result.moveError)
        useAppStore.getState().setFileMoveWarning(
          "Couldn't move the file out of the temp folder — it may be deleted by the OS. Save it somewhere safe."
        )
      }
      // Reload config since locked_fields (and possibly identity) changed
      await loadFileContents()
      successRef.current = true
      useAppStore.getState().setAgentNeedsReview(false)
      // The sidebar row's "Not reviewed" marker goes now, not at the next folder scan.
      const acceptedPath = useDocumentStore.getState().filePath
      if (acceptedPath) useTrackedDirsStore.getState().updateFileEntry(acceptedPath, { reviewed: true }, openSliceRuntime())
      setDialog(false)
      resetSteps()
      if (startAfter) await startAgentNow()
    } catch (err) {
      console.error('[AgentReviewDialog] Accept error:', err)
      if (useAppStore.getState().agentReviewDialogOpen) {
        setAcceptError(err instanceof Error ? err.message : (claim ? 'Claim failed.' : 'Accept failed.'))
        await refreshSummary()
      }
    } finally {
      setLoading(false)
    }
  }, [setDialog, loadFileContents, resetSteps, model, limited, agentSummary, refreshSummary, startAgentNow, reviewedPathRef])

  const handleAccept = useCallback(() => finishAccept(false), [finishAccept])

  /** Template mode's only accept path: claim the template file, then hand the result back. */
  const handleClaimTemplate = useCallback(async () => {
    const review = useAppStore.getState().templateReview
    if (!review) return
    const pw = password.trim()
    if (requiresPassword && !skipPassword && !pw) {
      setPasswordError('Enter the password to claim.')
      return
    }
    setLoading(true)
    setAcceptError(null)
    try {
      const result = await templateApi(review).acceptTemplateReview({ id: review.id, digest: review.summary.digest, password: pw || undefined })
      if (!result.success) {
        setAcceptError(result.error || 'Claim failed.')
        await refreshSummary()
        return
      }
      successRef.current = true
      resetSteps()
      useAppStore.getState().closeTemplateReview(true)
    } catch (err) {
      console.error('[AgentReviewDialog] Template claim error:', err)
      setAcceptError(err instanceof Error ? err.message : 'Claim failed.')
    } finally {
      setLoading(false)
    }
  }, [password, requiresPassword, skipPassword, resetSteps, refreshSummary])

  const handleClaim = useCallback(async (startAfter: boolean) => {
    const pw = password.trim()
    if (requiresPassword && !skipPassword && !pw) {
      setPasswordError('Enter the password to claim.')
      return
    }
    // Verify the share password first — adoption itself happens inside the
    // claim on main's side (adopt: false), so a wrong password just retries
    // against an untouched file.
    if (pw) {
      setLoading(true)
      try {
        const result = await openApi().unlockEnvelopeWithPassword(pw, false)
        if (!result.success) {
          setPasswordError("That password didn't unlock it — check with the sender.")
          setLoading(false)
          return
        }
      } catch (err) {
        console.error('[AgentReviewDialog] Unlock error:', err)
        setPasswordError(err instanceof Error ? err.message : 'Unlock failed.')
        setLoading(false)
        return
      }
    }
    await finishAccept(true, startAfter)
  }, [password, requiresPassword, skipPassword, finishAccept])

  const handleReviewConfig = useCallback(async () => {
    // Close dialog without accepting — user wants to inspect config first.
    // Review will re-trigger next time the file is opened.
    successRef.current = true
    setDialog(false)
    resetSteps()
    expandRightPanelToTab('agent', 'config')
  }, [setDialog, expandRightPanelToTab, resetSteps])

  const handleCancel = useCallback(async () => {
    successRef.current = true
    setDialog(false)
    resetSteps()
    await closeFile()
  }, [setDialog, closeFile, resetSteps])

  /** Template mode's cancel: leave the file as it is and tell the caller nothing was accepted. */
  const handleCancelTemplate = useCallback(() => {
    successRef.current = true
    resetSteps()
    useAppStore.getState().closeTemplateReview(false)
  }, [resetSteps])

  const handleDialogClose = useCallback(() => {
    // Programmatic closes (accept, cancel, review-config) mark
    // successRef before the store close; consume the mark here.
    if (successRef.current) {
      successRef.current = false
      return
    }
    // Native close (Escape) or Dialog's own close button: the element is
    // closing on its own — just sync the store. Don't mark successRef; there
    // is no second close event coming to consume it (M3).
    if (useAppStore.getState().templateReview) {
      resetSteps()
      useAppStore.getState().closeTemplateReview(false)
      return
    }
    setDialog(false)
    resetSteps()
  }, [setDialog, resetSteps])

  const shownName = summary ? shownText(summary.name) : undefined
  const title = templateMode
    ? `${shownName ?? 'This'} template`
    : needsClaim ? `Review ${shownName ?? 'agent'}` : 'Review Agent'

  return (
    <Dialog lightDismiss={false} open={open} onClose={handleDialogClose} title={title} preventClose={loading} wide contentRef={contentRef}>
      <div key={step} ref={showStep} tabIndex={-1} role="group" aria-label={step === 'claim' ? `Claim ${shownName ?? 'agent'}` : title} className="outline-none">
      {summary && (
        step === 'review'
          ? <ReviewContent summary={summary} />
          : <ClaimContent
              summary={summary}
              password={password}
              setPassword={setPassword}
              passwordError={passwordError}
              setPasswordError={setPasswordError}
              skipPassword={skipPassword}
              onToggleSkipPassword={(skip) => {
                setSkipPassword(skip)
                // Entering skip mode hides the input — drop any typed password
                // so the claim doesn't attempt an unlock with stale text.
                if (skip) setPassword('')
                setPasswordError(null)
              }}
              onSubmit={() => { if (loading) return; if (templateMode) void handleClaimTemplate(); else void handleClaim(true) }}
              model={model}
              setModel={setModel}
              templateMode={templateMode}
            />
      )}
      </div>

      {summary && !templateMode && <LimitedAccessChoice summary={summary} on={limited} onChange={setLimited} />}

      {acceptError && (
        <p ref={errorRef} tabIndex={-1} className="mt-4 text-[11px] text-[var(--adf-ui-danger)] outline-none" role="alert">
          {acceptError}
        </p>
      )}

      <div className={`flex justify-between items-center ${acceptError ? 'mt-2' : 'mt-5'}`}>
        {step === 'review' ? (
          <Button
            onClick={templateMode ? handleCancelTemplate : handleCancel}
            variant={templateMode ? 'ghost' : 'danger'}
            disabled={loading}
          >
            {templateMode ? 'Cancel' : 'Reject & Close'}
          </Button>
        ) : (
          <Button
            onClick={() => { setAcceptError(null); setStep('review') }}
            disabled={loading}
            variant="ghost"
          >
            ← Back
          </Button>
        )}
        <div className="flex gap-2">
          {step === 'review' && !templateMode && (
            <Button
              onClick={handleReviewConfig}
              disabled={loading}
            >
              Review Config
            </Button>
          )}
          {step === 'claim' && templateMode ? (
            <Button
              onClick={firstClick(handleClaimTemplate)}
              disabled={loading}
              loading={loading}
              variant="primary"
            >
              {loading ? 'Claiming...' : 'Claim'}
            </Button>
          ) : step === 'review' && needsClaim ? (
            <Button
              onClick={() => { setAcceptError(null); setStep('claim') }}
              variant="primary"
            >
              Continue
            </Button>
          ) : step === 'review' ? (
            <Button
              onClick={firstClick(handleAccept)}
              disabled={loading}
              loading={loading}
              variant="primary"
            >
              {loading ? 'Accepting...' : 'Accept & Open'}
            </Button>
          ) : (
            <>
              <Button
                onClick={firstClick(() => handleClaim(false))}
                disabled={loading}
                variant="ghost"
              >
                Claim only
              </Button>
              <Button
                onClick={firstClick(() => handleClaim(true))}
                disabled={loading}
                loading={loading}
                variant="primary"
              >
                {loading ? 'Claiming...' : 'Claim & Run'}
              </Button>
            </>
          )}
        </div>
      </div>
    </Dialog>
  )
}
