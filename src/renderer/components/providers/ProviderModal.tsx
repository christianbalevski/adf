import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ProviderConfig, ProviderKeyStatus } from '../../../shared/types/ipc.types'
import {
  LOCAL_MODELS_CATALOG_ENTRY,
  PROVIDER_CATALOG,
  PROVIDER_CATALOG_GROUPS,
  catalogEntryForProvider,
  isSubscriptionType,
  providerTypeHint,
  type ProviderCatalogEntry,
} from '../../../shared/constants/provider-catalog'
import { Dialog } from '../common/Dialog'
import { BrandMark } from '../common/BrandMark'
import { Tooltip } from '../common/Tooltip'
import { Button, IconButton, Select, TextInput } from '../ui'
import { ProviderAgentOverrides, ParamsEditor } from './ProviderAgentOverrides'
import { providerDotClass, providerStatusLabel, type ProviderTestStatus } from './provider-status'
import { hasCredential, keyProblemText, shownStatus, storedKeyProblem } from './provider-ready'
import { editPlaceholderField } from '../../utils/placeholder-field'
import { PickerTile } from '../common/PickerTile'
import { isLocalProvider, providerIcon } from './local-provider'
import { ProviderSaveError } from './ProviderSaveError'
import { LocalProviderForm } from '../local-models/LocalProviderForm'

export interface SubscriptionAuthState {
  authenticated: boolean
  email?: string
  loading: boolean
  /** Grok device-code flow in progress */
  device?: { userCode: string; verificationUri: string } | null
  flowError?: string
  /** False when the sign-in depends on a local tool (Claude Code) that isn't installed. */
  installed?: boolean
  installUrl?: string
  /** Installed version of the local tool, and the oldest this runtime supports. */
  version?: string
  minVersion?: string
  updateRequired?: boolean
  plan?: string
  /** Browser sign-in in progress (Claude Code). */
  flowPending?: boolean
  flowUrl?: string
  signOutHint?: string
  signIn: () => void
  signOut: () => void
  /** Paste-back for a sign-in page that shows a code instead of finishing on its own. */
  submitCode?: (code: string) => Promise<void> | void
  cancel?: () => void
  /** Look for the local tool again (after installing it). */
  recheck?: () => void
  /** Install or update the local tool, then sign in. */
  install?: () => void
  installing?: boolean
  /** Why the last install failed. */
  installError?: string
}

export interface ModelListState {
  models: string[]
  error?: string
  loading?: boolean
}

export interface ProviderModalProps {
  open: boolean
  onClose: () => void
  /** null = choose a provider to add */
  provider: ProviderConfig | null
  isDefault: boolean
  status?: ProviderTestStatus
  /** Why the last save of this provider was refused: its edits are not saved. */
  saveError?: string
  onPick: (entry: ProviderCatalogEntry) => void
  onUpdate: (patch: Partial<ProviderConfig>) => void
  onRemove: () => void
  onMakeDefault: () => void
  onTest: () => void
  models?: ModelListState
  onFetchModels: () => void
  /** Ask the provider for its models again, past any cached list. */
  onRefreshModels: () => void
  /** A key was pasted or the key field left with a new value: save, test, list models. */
  onKeyEntered?: () => void
  chatgpt: SubscriptionAuthState
  grok: SubscriptionAuthState
  claude: SubscriptionAuthState
  /** Agents whose .adf carries a copy of this provider (keyed or not). */
  onCarrierCountChange?: (count: number) => void
  /** One line above the picker and the form: why the modal opened (the at-need sheet). */
  intro?: React.ReactNode
  /**
   * Done on the form. Defaults to onClose; the at-need sheet passes its own
   * so "Done" (apply and start) and Escape/X (cancel) can differ.
   */
  onDone?: (model?: string) => void
  /** Offers Local models first in the picker (the at-need sheet). In Settings it has its own row instead. */
  onPickLocal?: () => void
  /**
   * Done stays disabled until the provider has a key or a sign-in and a
   * default model, with this text under the model field. The at-need sheet
   * needs a working model to hand the blocked agent.
   */
  requireDefaultModel?: string
}

export function ProviderModal(props: ProviderModalProps) {
  const { open, onClose, provider } = props
  const entry = provider ? catalogEntryForProvider(provider) : undefined
  const title = provider ? (provider.name || entry?.label || 'Provider') : 'Add a provider'

  return (
    <Dialog open={open} onClose={onClose} title={title} wide lightDismiss={!provider}>
      {props.intro && <p className="mb-3 text-[12px] text-[var(--adf-ui-text-muted)]">{props.intro}</p>}
      {provider && isLocalProvider(provider) ? <LocalProviderForm {...props} provider={provider} />
        : provider ? <ProviderForm key={provider.id} {...props} provider={provider} entry={entry} /> : <ProviderPicker onPick={props.onPick} onPickLocal={props.onPickLocal} />}
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Picker
// ---------------------------------------------------------------------------

function ProviderPicker({ onPick, onPickLocal }: { onPick: (entry: ProviderCatalogEntry) => void; onPickLocal?: () => void }) {
  const [query, setQuery] = useState('')
  const q = query.trim().toLowerCase()
  const visible = useMemo(
    () => (q ? PROVIDER_CATALOG.filter((e) => `${e.label} ${e.description} ${e.type}`.toLowerCase().includes(q)) : PROVIDER_CATALOG),
    [q],
  )
  const showLocal = !!onPickLocal && 'local models built in download llama.cpp gguf offline'.includes(q)

  return (
    <div className="space-y-3">
      <TextInput
        autoFocus
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search providers…"
        aria-label="Search providers"
      />
      <div className="max-h-[60vh] space-y-4 overflow-y-auto pr-1">
        {showLocal && (
          <section>
            <div className="mb-1.5 flex items-baseline gap-2">
              <h3 className="text-[12px] font-semibold uppercase tracking-wide text-[var(--adf-ui-text-muted)]">Built in</h3>
              <span className="text-[11px] text-[var(--adf-ui-text-subtle)]">No account or key</span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <PickerTile
                icon={<BrandMark iconKey={providerIcon(LOCAL_MODELS_CATALOG_ENTRY)} label={LOCAL_MODELS_CATALOG_ENTRY.label} size={28} />}
                title={LOCAL_MODELS_CATALOG_ENTRY.label}
                detail="Download a model and run it on the server."
                onClick={() => onPickLocal?.()}
              />
            </div>
          </section>
        )}
        {PROVIDER_CATALOG_GROUPS.map((group) => {
          const entries = visible.filter((e) => e.group === group.id)
          if (entries.length === 0) return null
          return (
            <section key={group.id}>
              <div className="mb-1.5 flex items-baseline gap-2">
                <h3 className="text-[12px] font-semibold uppercase tracking-wide text-[var(--adf-ui-text-muted)]">{group.label}</h3>
                <span className="text-[11px] text-[var(--adf-ui-text-subtle)]">{group.hint}</span>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {entries.map((e) => (
                  <PickerTile
                    key={e.key}
                    icon={<BrandMark iconKey={e.iconKey} label={e.label} size={28} />}
                    title={e.label}
                    detail={e.description}
                    onClick={() => onPick(e)}
                  />
                ))}
              </div>
            </section>
          )
        })}
        {visible.length === 0 && !showLocal && (
          <p className="py-6 text-center text-[12px] text-[var(--adf-ui-text-subtle)]">
            Nothing matches. Any endpoint that speaks the OpenAI API works with the OpenAI-compatible tile.
          </p>
        )}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Form
// ---------------------------------------------------------------------------

function Field({ label, hint, children }: { label: string; hint?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div>
      <label className="mb-0.5 block text-[11px] text-[var(--adf-ui-text-muted)]">{label}</label>
      {children}
      {hint && <p className="mt-0.5 text-[10.5px] text-[var(--adf-ui-text-subtle)]">{hint}</p>}
    </div>
  )
}

/** Under the key field: the stored key is not there, and how to get it back. */
function StoredKeyProblem({ problem }: { problem: ProviderKeyStatus }) {
  return (
    <span role="alert" className="text-[var(--adf-ui-warning)]">
      {keyProblemText(problem)}
      {problem === 'unavailable' && " If the owner identity has a passphrase, run adf identity unlock there. If the key still can't be read, restart the ADF daemon."}
    </span>
  )
}

function ProviderForm({
  provider, entry, isDefault, status, saveError, onUpdate, onRemove, onMakeDefault, onTest, onClose,
  models, onFetchModels, onRefreshModels, onKeyEntered, chatgpt, grok, claude, onCarrierCountChange, onDone, requireDefaultModel,
}: ProviderModalProps & { provider: ProviderConfig; entry?: ProviderCatalogEntry }) {
  const subscription = isSubscriptionType(provider.type)
  const auth = provider.type === 'chatgpt-subscription' ? chatgpt
    : provider.type === 'grok-subscription' ? grok
    : provider.type === 'claude-subscription' ? claude
    : null
  const doneReason = requireDefaultModel ? doneBlockedReason(provider, status, auth, entry?.label ?? provider.name) : null
  const doneBlocked = !!doneReason
  const shown = shownStatus(provider, status)
  const storedKey = storedKeyProblem(provider)
  const keyCheck = useKeyCheck(provider, !!entry?.keyOptional, !!models?.models?.length, onKeyEntered)
  const [customModel, setCustomModel] = useState(false)
  const modelList = models?.models ?? []
  const listMode = modelList.length > 0 && !customModel
  // Catalog base URLs carry one uppercase placeholder (YOUR_ACCOUNT_ID, YOUR_RESOURCE).
  const baseUrlPlaceholder = provider.baseUrl.match(/YOUR_[A-Z0-9_]+/)?.[0]

  return (
    <div className="space-y-4">
      {saveError && <ProviderSaveError message={saveError} />}
      {/* Identity + status */}
      <div className="flex items-center gap-3">
        <BrandMark iconKey={entry?.iconKey} label={entry?.label ?? provider.name} size={36} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px]">
            <span className="flex items-center gap-1.5 text-[var(--adf-ui-text-muted)]">
              <span className={`h-2 w-2 shrink-0 rounded-full ${providerDotClass(shown)}`} />
              {providerStatusLabel(shown)}
            </span>
            {isDefault ? (
              <span className="rounded bg-[var(--adf-ui-warning-subtle)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--adf-ui-warning)]">Default for new agents</span>
            ) : (
              <button type="button" onClick={onMakeDefault} className="text-[11px] text-[var(--adf-ui-accent)] underline-offset-2 hover:underline">Make default for new agents</button>
            )}
          </div>
          <p className="mt-0.5 text-[10.5px] text-[var(--adf-ui-text-subtle)]">{providerTypeHint(provider.type)}</p>
        </div>
        <Button variant="secondary" size="compact" onClick={onTest} disabled={status === 'testing'} loading={status === 'testing'}>
          {status === 'testing' ? 'Testing…' : 'Test'}
        </Button>
      </div>

      {/* App default */}
      <section className="space-y-2.5">
        <div>
          <div className="text-[13px] font-medium text-[var(--adf-ui-text)]">App values</div>
          <p className="mt-0.5 text-[12px] leading-5 text-[var(--adf-ui-text-muted)]">Used by every agent on this provider, unless the agent carries its own copy.</p>
        </div>
        <Field label="Name">
          <TextInput aria-label="Provider name" type="text" value={provider.name} onChange={(e) => onUpdate({ name: e.target.value })} placeholder={entry?.label} />
        </Field>
        {provider.type === 'openai-compatible' && (
          <Field
            label="Base URL"
            hint={baseUrlPlaceholder
              ? <span className="text-[var(--adf-ui-warning)]">Replace {baseUrlPlaceholder} with your own value.</span>
              : 'The root the /chat/completions path is appended to.'}
          >
            <TextInput aria-label="Base URL" type="text" value={provider.baseUrl} onChange={(e) => onUpdate({ baseUrl: e.target.value })} onBlur={keyCheck.onUrlBlur} placeholder={entry?.baseUrl ?? 'http://localhost:1234/v1'} className="font-mono text-[12px]" />
          </Field>
        )}

        {auth ? (
          window.adfApi?.platform === 'web' && provider.type === 'chatgpt-subscription' && !auth.authenticated
            ? <Field label="Account"><p className="text-[12px] leading-5 text-[var(--adf-ui-text-muted)]">Sign in to ChatGPT from the desktop app on the daemon host, then reload this page. Existing daemon sign-ins can be used here.</p></Field>
            : <SubscriptionAuth auth={auth} label={entry?.label ?? provider.name} />
        ) : (
          <Field
            label="API key"
            hint={storedKey ? <StoredKeyProblem problem={storedKey} /> : (keyCheck.checked && keyCheckResult(status, !!(provider.apiKey ?? '').trim())) || (provider.apiKeyStorage === 'secret-store'
              ? 'Kept in the OS keychain, shared with the ADF CLI.'
              : entry?.keysUrl ? <ExternalLink href={entry.keysUrl}>Get a key ↗</ExternalLink> : entry?.keyOptional ? 'Most local servers accept any value or none.' : undefined)}
          >
            <TextInput
              aria-label="API key"
              type="password"
              value={provider.apiKey}
              // The daemon answers a stored key as a placeholder (§4.2): typing replaces it, never edits it.
              onChange={(e) => { keyCheck.onKeyChange(); onUpdate({ apiKey: editPlaceholderField(provider.apiKey ?? '', e.target.value) }) }}
              onPaste={keyCheck.onKeyPaste}
              onBlur={keyCheck.onKeyBlur}
              placeholder={entry?.keyPlaceholder ?? 'API key'}
              className="font-mono text-[12px]"
            />
          </Field>
        )}

        <Field label="Default model" hint={models?.error ? <span className="text-[var(--adf-ui-danger)]">{models.error}</span> : requireDefaultModel ?? 'Agents can pick another model; this is the starting point.'}>
          {models?.loading && modelList.length === 0 ? (
            <div className="px-1 py-1.5 text-[12px] text-[var(--adf-ui-text-subtle)]">Loading models…</div>
          ) : listMode ? (
            <div className="flex gap-1.5">
              <Select
                aria-label="Default model"
                className="flex-1"
                value={modelList.includes(provider.defaultModel ?? '') ? provider.defaultModel : '__custom__'}
                onChange={(e) => {
                  if (e.target.value === '__custom__') setCustomModel(true)
                  else onUpdate({ defaultModel: e.target.value })
                }}
              >
                {modelList.map((m) => <option key={m} value={m}>{m}</option>)}
                {provider.defaultModel && !modelList.includes(provider.defaultModel) && <option value={provider.defaultModel}>{provider.defaultModel} (current)</option>}
                <option value="__custom__">Type a model id…</option>
              </Select>
              <Tooltip tip="Refresh model list" className="flex">
                {/* Not `disabled` while loading: that would drop focus from the button just clicked. */}
                <IconButton aria-label="Refresh model list" aria-busy={models?.loading || undefined} size="default" onClick={() => { if (!models?.loading) onRefreshModels() }}>
                  <span className={models?.loading ? 'animate-spin' : undefined}>↻</span>
                </IconButton>
              </Tooltip>
            </div>
          ) : (
            <div className="flex gap-1.5">
              <TextInput aria-label="Default model" type="text" value={provider.defaultModel ?? ''} onChange={(e) => onUpdate({ defaultModel: e.target.value })} placeholder={entry?.modelPlaceholder ?? 'model id'} className="flex-1" />
              {modelList.length > 0 ? (
                <Button variant="ghost" size="compact" className="whitespace-nowrap" onClick={() => setCustomModel(false)}>Pick from list</Button>
              ) : (
                <Button variant="ghost" size="compact" className="whitespace-nowrap" onClick={onFetchModels}>Fetch models</Button>
              )}
            </div>
          )}
        </Field>

        <details className="group rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-border)] px-2.5 py-1.5">
          <summary className="cursor-pointer select-none text-[12px] text-[var(--adf-ui-text-muted)] hover:text-[var(--adf-ui-text)]">Advanced</summary>
          <div className="mt-2 space-y-2.5">
            <Field label="Request delay (ms)" hint="Pause before each request to stay under a rate limit. 0 = none.">
              <TextInput
                aria-label="Request delay in milliseconds"
                type="number" min={0} step={100}
                value={provider.requestDelayMs ?? 0}
                onChange={(e) => onUpdate({ requestDelayMs: Math.max(0, parseInt(e.target.value) || 0) })}
              />
            </Field>
            <ParamsEditor params={provider.params ?? []} onChange={(params) => onUpdate({ params })} />
          </div>
        </details>
      </section>

      {/* Agents carrying a copy of this provider */}
      {!subscription && (
        <section className="border-t border-[var(--adf-ui-separator)] pt-3">
          <ProviderAgentOverrides provider={provider} apiKeyPlaceholder={entry?.keyPlaceholder} onCountChange={onCarrierCountChange} />
        </section>
      )}
      {subscription && (
        <p className="border-t border-[var(--adf-ui-separator)] pt-3 text-[11px] text-[var(--adf-ui-text-subtle)]">
          Subscription sign-ins are shared by every agent; no per-agent copies.
        </p>
      )}

      {/* Footer */}
      <div className="flex items-center justify-between border-t border-[var(--adf-ui-separator)] pt-3">
        <Button variant="ghost" size="compact" className="text-[var(--adf-ui-danger)]" onClick={onRemove}>Remove provider</Button>
        <span className="flex items-center gap-2">
          {doneReason && <span className="text-[11px] text-[var(--adf-ui-text-subtle)]">{doneReason}</span>}
          <Button variant="primary" onClick={() => (onDone ?? onClose)()} disabled={doneBlocked}>Done</Button>
        </span>
      </div>
    </div>
  )
}

/** Why Done is off on the at-need sheet: no key or sign-in yet, or no model. Null: Done is on. */
export function doneBlockedReason(
  provider: ProviderConfig,
  status: ProviderTestStatus | undefined,
  auth: Pick<SubscriptionAuthState, 'authenticated'> | null,
  label: string,
): string | null {
  if (!hasCredential(provider, status, !!auth?.authenticated)) return auth ? `Sign in with ${label} first.` : 'Enter an API key first.'
  if (!(provider.defaultModel ?? '').trim()) return 'Pick a model first.'
  return null
}

/** The key check's outcome under the key field; undefined while there is nothing to say. */
export function keyCheckResult(status: ProviderTestStatus | undefined, hasKey: boolean): React.ReactNode {
  if (status === 'testing') return 'Checking…'
  if (status === 'ok') return <span className="text-[var(--adf-ui-success)]">Connected</span>
  if (status === 'failed') return <span className="text-[var(--adf-ui-danger)]">{hasKey ? 'Key rejected' : 'Connection failed'}</span>
  if (status === 'offline') return <span className="text-[var(--adf-ui-text-muted)]">No response from server</span>
  return undefined
}

/**
 * When the form checks the key on its own: on paste, on leaving the key field
 * with a new key, on leaving the base URL field with a new address, and once
 * on opening a local server that needs no key. `checked`: a check ran for
 * what the fields hold now, so its result is shown under the key.
 */
function useKeyCheck(provider: ProviderConfig, keyOptional: boolean, hasModels: boolean, onKeyEntered?: () => void) {
  const key = provider.apiKey ?? ''
  const lastKey = useRef(key)
  const lastUrl = useRef(provider.baseUrl)
  const pasted = useRef(false)
  const [checked, setChecked] = useState(false)
  const run = useCallback(() => {
    if (!onKeyEntered) return
    lastKey.current = provider.apiKey ?? ''
    lastUrl.current = provider.baseUrl
    setChecked(true)
    onKeyEntered()
  }, [onKeyEntered, provider.apiKey, provider.baseUrl])
  const keyIsNew = () => !!key.trim() && key !== lastKey.current
  // The pasted value lands through onChange; check once it is in the props.
  useEffect(() => {
    if (!pasted.current) return
    pasted.current = false
    if (keyIsNew()) run()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  useEffect(() => {
    if (keyOptional && !hasModels) run()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return {
    checked,
    onKeyChange: () => setChecked(false),
    onKeyPaste: () => { pasted.current = true },
    onKeyBlur: () => { if (keyIsNew()) run() },
    onUrlBlur: () => { if (provider.baseUrl.trim() && provider.baseUrl !== lastUrl.current) run() },
  }
}

function SubscriptionAuth({ auth, label }: { auth: SubscriptionAuthState; label: string }) {
  if (!auth.version) return <SubscriptionAccount auth={auth} label={label} />
  return (
    <>
      <LocalToolVersion auth={auth} />
      <SubscriptionAccount auth={auth} label={label} />
    </>
  )
}

/** Installed Claude Code version, and whether this runtime can use it. */
function LocalToolVersion({ auth }: { auth: SubscriptionAuthState }) {
  const outdated = !!auth.updateRequired
  return (
    <Field
      label="Claude Code"
      hint={outdated
        ? <span className="text-[var(--adf-ui-danger)]">ADF needs version {auth.minVersion} or newer.</span>
        : auth.minVersion ? `ADF needs version ${auth.minVersion} or newer.` : undefined}
    >
      <div className="flex items-center justify-between gap-2 rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-border)] bg-[var(--adf-ui-surface-raised)] px-2.5 py-1.5">
        <span className="font-mono text-[12px] text-[var(--adf-ui-text)]">{auth.version}</span>
        <span className="flex items-center gap-1.5">
          <span className={`text-[11px] ${outdated ? 'text-[var(--adf-ui-danger)]' : 'text-[var(--adf-ui-success)]'}`}>
            {outdated ? 'Update required' : 'Supported'}
          </span>
          {outdated && auth.recheck && <Button variant="ghost" size="compact" onClick={auth.recheck}>Check again</Button>}
        </span>
      </div>
    </Field>
  )
}

function SubscriptionAccount({ auth, label }: { auth: SubscriptionAuthState; label: string }) {
  if (auth.updateRequired) {
    return (
      <Field label="Account" hint={auth.installError && !auth.installing ? <span className="text-[var(--adf-ui-danger)]">{auth.installError}</span> : undefined}>
        {auth.install
          ? (
            <Button variant="primary" className="w-full" onClick={auth.install} disabled={auth.installing} loading={auth.installing}>
              {auth.installing ? 'Updating Claude Code…' : 'Update Claude Code and sign in'}
            </Button>
          )
          : <p className="text-[12px] text-[var(--adf-ui-text-subtle)]">Update Claude Code to sign in with {label}.</p>}
      </Field>
    )
  }
  if (auth.authenticated) {
    const plan = auth.plan ? ` · ${auth.plan.charAt(0).toUpperCase()}${auth.plan.slice(1)} plan` : ''
    return (
      <Field label="Account" hint={auth.flowError ? <span className="text-[var(--adf-ui-danger)]">{auth.flowError}</span> : auth.signOutHint}>
        <div className="flex items-center justify-between rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-success)]/40 bg-[var(--adf-ui-success-subtle)] px-2.5 py-1.5">
          <span className="text-[12px] text-[var(--adf-ui-success)]">Signed in{auth.email ? ` as ${auth.email}` : ''}{plan}</span>
          <Button variant="ghost" size="compact" className="text-[var(--adf-ui-danger)]" onClick={auth.signOut}>Sign out</Button>
        </div>
      </Field>
    )
  }
  if (auth.installed === false) {
    // If the one-click install fails, fall back to installing by hand.
    const failed = !!auth.installError && !auth.installing
    return (
      <Field
        label="Account"
        hint={failed
          ? <span className="text-[var(--adf-ui-danger)]">{auth.installError}</span>
          : auth.installing ? 'This can take a minute.' : undefined}
      >
        <div className="space-y-2 rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-border)] bg-[var(--adf-ui-surface-raised)] px-3 py-2.5">
          <p className="text-[12px] leading-5 text-[var(--adf-ui-text)]">{label} uses your Claude Pro or Max plan via Claude Code.</p>
          {auth.install && (
            <Button variant="primary" className="w-full" onClick={auth.install} disabled={auth.installing} loading={auth.installing}>
              {auth.installing ? 'Installing Claude Code…' : 'Install Claude Code and sign in'}
            </Button>
          )}
          {(failed || !auth.install) && (
            <div className="flex gap-1.5">
              {auth.installUrl && (
                <Button variant="secondary" className="flex-1" onClick={() => window.open(auth.installUrl, '_blank', 'noopener,noreferrer')}>Install manually</Button>
              )}
              {auth.recheck && <Button variant="secondary" onClick={auth.recheck}>Check again</Button>}
            </div>
          )}
        </div>
      </Field>
    )
  }
  if (auth.flowPending) {
    return <PendingBrowserSignIn auth={auth} />
  }
  if (auth.device) {
    return (
      <Field label="Account">
        <div className="space-y-1.5 rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-border)] bg-[var(--adf-ui-surface-raised)] px-3 py-2.5">
          <p className="text-[12px] text-[var(--adf-ui-text)]">{window.adfApi?.platform === 'web' ? 'Open the sign-in page below and confirm this code:' : 'A browser window opened. Confirm this code there:'}</p>
          <div className="select-all text-center font-mono text-lg tracking-widest text-[var(--adf-ui-text)]">{auth.device.userCode}</div>
          <p className="text-[10.5px] text-[var(--adf-ui-text-subtle)]">
            Waiting for approval… If no window opened, visit <a href={auth.device.verificationUri} target="_blank" rel="noopener noreferrer" className="select-all break-all underline">{auth.device.verificationUri}</a> and enter the code.
          </p>
        </div>
      </Field>
    )
  }
  return (
    <Field label="Account" hint={auth.flowError ? <span className="text-[var(--adf-ui-danger)]">{auth.flowError}</span> : `Requires an eligible ${label} plan.`}>
      <Button variant="primary" className="w-full" onClick={auth.signIn} disabled={auth.loading} loading={auth.loading}>
        {auth.loading ? 'Signing in…' : `Sign in with ${label}`}
      </Button>
    </Field>
  )
}

function PendingBrowserSignIn({ auth }: { auth: SubscriptionAuthState }) {
  const [code, setCode] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const submit = async () => {
    if (!auth.submitCode || !code.trim()) return
    setSubmitting(true)
    try {
      await auth.submitCode(code)
      setCode('')
    } finally {
      setSubmitting(false)
    }
  }
  return (
    <Field label="Account" hint={auth.flowError ? <span className="text-[var(--adf-ui-danger)]">{auth.flowError}</span> : undefined}>
      <div className="space-y-2 rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-border)] bg-[var(--adf-ui-surface-raised)] px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <p className="text-[12px] text-[var(--adf-ui-text)]">Finish signing in in your browser…</p>
          {auth.cancel && <Button variant="ghost" size="compact" onClick={auth.cancel}>Cancel</Button>}
        </div>
        {auth.flowUrl && (
          <p className="text-[11px]"><ExternalLink href={auth.flowUrl}>Open sign-in page ↗</ExternalLink></p>
        )}
        {auth.submitCode && (
          <form className="space-y-1" onSubmit={(e) => { e.preventDefault(); void submit() }}>
            <p className="text-[10.5px] text-[var(--adf-ui-text-subtle)]">If the page shows a code, paste it here.</p>
            <div className="flex gap-1.5">
              <TextInput aria-label="Sign-in code" type="text" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Code" className="flex-1 font-mono text-[12px]" />
              <Button type="submit" variant="secondary" size="compact" disabled={!code.trim() || submitting} loading={submitting}>Submit</Button>
            </div>
          </form>
        )}
      </div>
    </Field>
  )
}

function ExternalLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      onClick={(e) => { e.preventDefault(); window.open(href, '_blank', 'noopener,noreferrer') }}
      className="text-[var(--adf-ui-accent)] underline-offset-2 hover:underline"
    >
      {children}
    </a>
  )
}
