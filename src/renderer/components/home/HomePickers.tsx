import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAppStore } from '../../stores/app.store'
import { selectTrackedSlice, useTrackedDirsStore } from '../../stores/tracked-dirs.store'
import { requestSettingsRuntime } from '../../stores/settings-runtime.store'
import { runtimeName } from '../../stores/runtimes.store'
import { apiFor } from '../../utils/runtime-api'
import { LOCAL_RUNTIME, type RuntimeId } from '../../../shared/runtime-tag'
import { resolveTemplate, useTemplates } from '../../hooks/useTemplates'
import type { AgentTemplateSummary } from '../../../shared/types/ipc.types'
import { catalogEntryForProvider } from '../../../shared/constants/provider-catalog'
import { BrandMark } from '../common/BrandMark'
import { Tooltip } from '../common/Tooltip'
import { providerDotClass, providerStatusLabel } from '../providers/provider-status'
import { keyProblem, shownStatus } from '../providers/provider-ready'
import { useHomeProviders } from './HomeProviders'
import { isLocalProvider, providerIcon } from '../providers/local-provider'
import { localModelLabel } from '../local-models/local-models-view'
import { openLocalModels } from '../local-models/open-local-models'
import { LOCAL_PROVIDER_NAME, LOCAL_PROVIDER_PRESET } from '../../../shared/types/local-models.types'

/* ------------------------------------------------------------------------ */
/* Popover                                                                   */
/* ------------------------------------------------------------------------ */

/**
 * A small menu that opens upward from a chip in the composer footer. Closes
 * on outside press or Escape. Items are plain buttons; the caller decides
 * what they do.
 */
function Popover({ open, onClose, children, align = 'left' }: {
  open: boolean
  onClose: () => void
  children: React.ReactNode
  align?: 'left' | 'right'
}) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.parentElement?.contains(e.target as Node)) onClose()
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, onClose])
  if (!open) return null
  return (
    <div
      ref={ref}
      role="menu"
      className={`absolute bottom-full z-20 mb-1.5 min-w-[220px] max-w-[340px] max-h-[min(50vh,520px)] overflow-y-auto rounded-lg border border-[var(--adf-ui-border)] bg-[var(--adf-ui-surface)] p-1 shadow-float ${align === 'right' ? 'right-0' : 'left-0'}`}
    >
      {children}
    </div>
  )
}

function MenuItem({ onClick, selected, children, muted }: {
  onClick: () => void
  selected?: boolean
  muted?: boolean
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={selected}
      onClick={onClick}
      className={`flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-[12px] transition-colors hover:bg-[var(--adf-ui-surface-hover)] ${muted ? 'text-[var(--adf-ui-text-muted)]' : 'text-[var(--adf-ui-text)]'} ${selected ? 'bg-[var(--adf-ui-accent-subtle)]' : ''}`}
    >
      {children}
    </button>
  )
}

function MenuRule() {
  return <div className="my-1 border-t border-[var(--adf-ui-separator)]" />
}

const chipClass = 'inline-flex h-8 w-full min-w-0 items-center gap-1 rounded-md px-1.5 text-[13px] text-[var(--adf-ui-text-muted)] transition-colors hover:bg-[var(--adf-ui-surface-hover)] hover:text-[var(--ink)]'

function Caret() {
  return (
    <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 text-[var(--adf-ui-text-subtle)]" aria-hidden>
      <path d="m18 15-6-6-6 6" />
    </svg>
  )
}

/* ------------------------------------------------------------------------ */
/* Template                                                                  */
/* ------------------------------------------------------------------------ */

/** Shipped templates lead the menu, in the order Studio ships them. */
const SHIPPED_ORDER: Record<string, number> = { standard: 0, sandboxed: 1, 'full-access': 2 }

function templateRank(t: AgentTemplateSummary): number {
  return t.shipped ? SHIPPED_ORDER[t.shipped] ?? 3 : 100
}

/**
 * The template the next new agent is built from, as a chip in the composer
 * footer. New agents get everything in a template except its identity and
 * history. Picking one also pre-fills the provider chip with the template's
 * provider and model when that provider is configured here, so what the chips
 * show is what the agent starts on. Templates are files in the templates
 * folder; "Manage templates…" opens Settings → Agent templates.
 */
export function TemplatePickerChip({ runtime }: { runtime: RuntimeId }) {
  const openSettingsAt = useAppStore((s) => s.openSettingsAt)
  const homeTemplateId = useAppStore((s) => s.homeTemplateId)
  const setHomeTemplateId = useAppStore((s) => s.setHomeTemplateId)
  const setHomeModelId = useAppStore((s) => s.setHomeModelId)
  const { templates, defaultId, loaded } = useTemplates(runtime)
  const { providers, setHomeProviderId } = useHomeProviders()
  const [menuOpen, setMenuOpen] = useState(false)
  const closeMenu = useCallback(() => setMenuOpen(false), [])

  const pick = useCallback((t: AgentTemplateSummary) => {
    setHomeTemplateId(t.id === defaultId ? null : t.id)
    // The template's provider only carries over when this Studio has it;
    // otherwise the chip falls back to the app default with no model.
    if (t.modelProvider && providers.some((p) => p.id === t.modelProvider)) {
      setHomeProviderId(t.modelProvider)
      setHomeModelId(t.modelId ?? null)
    } else {
      setHomeProviderId(null)
      setHomeModelId(null)
    }
    closeMenu()
  }, [closeMenu, defaultId, providers, setHomeModelId, setHomeProviderId, setHomeTemplateId])

  if (!loaded) {
    return <span className="inline-block h-6 w-32 animate-pulse rounded-full bg-[var(--adf-ui-surface-raised)]" aria-busy="true" />
  }

  const current = resolveTemplate(templates, defaultId, homeTemplateId)
  if (!current) return null

  const ordered = [...templates].sort((a, b) => templateRank(a) - templateRank(b) || a.name.localeCompare(b.name))

  // The template's own note when it has one, else the agent's description,
  // else what picking it does. A warning follows on its own line.
  return (
    <div className="relative min-w-0 max-w-[220px]">
      <Tooltip tip={`Template: ${current.name}`} className="flex">
        <button
          type="button"
          onClick={() => setMenuOpen((v) => !v)}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={`Template: ${current.name}`}
          className={chipClass}
        >
          <TemplateIcon />
          <span className="min-w-0 truncate">{current.name}</span>
          <Caret />
        </button>
      </Tooltip>
      <Popover open={menuOpen} onClose={closeMenu}>
        {ordered.map((t) => (
          <MenuItem key={t.id} selected={t.id === current.id} onClick={() => pick(t)}>
            <TemplateIcon />
            <span className="min-w-0 truncate">{t.name}</span>
            {t.warning && (
              <Tooltip tip={t.warning} className="flex shrink-0 items-center">
                <WarningTriangle />
              </Tooltip>
            )}
            <span className="flex-1" />
            {t.reviewed === false && <span className="shrink-0 text-[11px] text-[var(--adf-ui-text-subtle)]">Not reviewed</span>}
            {t.id === defaultId && <span className="shrink-0 text-[11px] text-[var(--adf-ui-text-subtle)]">default</span>}
          </MenuItem>
        ))}
        <MenuRule />
        <MenuItem muted onClick={() => { closeMenu(); requestSettingsRuntime(runtime); openSettingsAt('template') }}>
          <TemplateIcon />
          Manage templates…
        </MenuItem>
      </Popover>
    </div>
  )
}

/* ------------------------------------------------------------------------ */
/* Provider                                                                  */
/* ------------------------------------------------------------------------ */

/**
 * The provider and model the next new agent starts on, as a chip in the
 * composer footer. The menu lists the configured providers as rows with
 * their status; only the selected provider is expanded, showing its models
 * in a scrolling list with a filter box once the list is long (some
 * providers list hundreds). Clicking another provider selects it on its
 * default model and expands it in place; clicking the expanded one folds it.
 * Then "Add provider…" (the provider sheet, in place) and a gear that opens
 * Settings → Providers. A provider's models are fetched the first time it is
 * expanded; until they arrive the group offers the default model alone. The
 * list belongs to HomeProvidersProvider, shared with the setup action.
 */
export function ProviderPickerChip({ runtime }: { runtime: RuntimeId }) {
  const openSettingsAt = useAppStore((s) => s.openSettingsAt)
  const homeModelId = useAppStore((s) => s.homeModelId)
  const setHomeModelId = useAppStore((s) => s.setHomeModelId)
  const { providers, usable, loaded, status, selectedId, selected, setHomeProviderId, models, fetchModels, openPicker } = useHomeProviders()
  const [menuOpen, setMenuOpen] = useState(false)
  const closeMenu = useCallback(() => setMenuOpen(false), [])

  // Only the expanded provider is asked for its models, once per session: a
  // provider that failed keeps its error rather than retrying on every open.
  const [folded, setFolded] = useState(false)
  const [filter, setFilter] = useState('')
  const expandedId = menuOpen && !folded ? selectedId : null
  const asked = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (!expandedId || models[expandedId] || asked.current.has(expandedId)) return
    asked.current.add(expandedId)
    void fetchModels(expandedId)
  }, [expandedId, models, fetchModels])
  useEffect(() => {
    if (!menuOpen) { setFolded(false); setFilter('') }
  }, [menuOpen])

  const pickProvider = useCallback((p: { id: string }) => {
    if (p.id === selectedId) { setFolded((v) => !v); return }
    setHomeProviderId(p.id)
    setHomeModelId(null)
    setFolded(false)
    setFilter('')
  }, [selectedId, setHomeModelId, setHomeProviderId])

  const pickModel = useCallback((p: { id: string; defaultModel?: string }, model: string | null) => {
    setHomeProviderId(p.id)
    setHomeModelId(model && model !== p.defaultModel ? model : null)
    closeMenu()
  }, [closeMenu, setHomeModelId, setHomeProviderId])

  if (!loaded) {
    return <span className="inline-block h-7 w-28 animate-pulse rounded-full bg-[var(--adf-ui-surface-raised)]" aria-busy="true" />
  }

  if (!selected) return null

  const entry = catalogEntryForProvider(selected)
  const label = selected.name || entry?.label || selected.type
  const st = shownStatus(selected, status[selected.id])
  const model = homeModelId ?? selected.defaultModel ?? null
  // The glyph says Local models; the space goes to the model's name.
  const local = isLocalProvider(selected) && !!model

  return (
    <div className="relative min-w-0 max-w-[220px]">
      <Tooltip className="flex" tip={`${providerStatusLabel(st)}${model ? ` · ${model}` : ''}`}>
        <button
          type="button"
          onClick={() => setMenuOpen((v) => !v)}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={model ? `Provider: ${label}, model: ${model}` : `Provider: ${label}`}
          className={chipClass}
        >
          <BrandMark iconKey={providerIcon(entry)} label={label} size={16} />
          <span className="min-w-0 truncate">{local ? localModelLabel(model) : label}</span>
          {model && !local && (
            <>
              <span className="shrink-0 text-[var(--adf-ui-text-subtle)]" aria-hidden>·</span>
              <span className="min-w-0 truncate text-[var(--adf-ui-text-muted)]">{model}</span>
            </>
          )}
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${providerDotClass(st)}`} aria-hidden />
          <Caret />
        </button>
      </Tooltip>
      <Popover open={menuOpen} onClose={closeMenu}>
        {usable.map((p) => {
          const e = catalogEntryForProvider(p)
          const name = p.name || e?.label || p.type
          const isSelected = p.id === selectedId
          const expanded = p.id === expandedId
          const shown = shownStatus(p, status[p.id])
          const problem = keyProblem(p, status[p.id])
          const current = isSelected ? homeModelId ?? p.defaultModel ?? null : null
          return (
            <div key={p.id}>
              <button
                type="button"
                role="menuitem"
                aria-expanded={expanded}
                onClick={() => pickProvider(p)}
                className={`flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-[12px] transition-colors hover:bg-[var(--adf-ui-surface-hover)] ${isSelected && !expanded ? 'bg-[var(--adf-ui-accent-subtle)]' : ''}`}
              >
                <BrandMark iconKey={providerIcon(e)} label={name} size={16} />
                <span className={`min-w-0 truncate ${expanded ? 'font-medium' : ''}`}>{name}</span>
                {isSelected && !expanded && current && (
                  <span className="min-w-0 flex-1 truncate text-[11px] text-[var(--adf-ui-text-muted)]">· {isLocalProvider(p) ? localModelLabel(current) : current}</span>
                )}
                {!(isSelected && !expanded && current) && <span className="flex-1" />}
                {problem && <span className="shrink-0 text-[11px] text-[var(--adf-ui-warning)]">{providerStatusLabel(shown)}</span>}
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${providerDotClass(shown)}`} aria-hidden />
                <span className={`transition-transform ${expanded ? '' : 'rotate-180'}`}><Caret /></span>
              </button>
              {expanded && (
                <ModelList
                  provider={p}
                  state={models[p.id]}
                  current={current}
                  usingDefault={isSelected && !homeModelId}
                  filter={filter}
                  onFilter={setFilter}
                  onPick={(mo) => pickModel(p, mo)}
                />
              )}
            </div>
          )
        })}
        <MenuRule />
        {usable.length < providers.length && (
          <MenuItem muted onClick={() => { closeMenu(); openLocalModels(runtime) }}>
            <BrandMark iconKey={LOCAL_PROVIDER_PRESET} label={LOCAL_PROVIDER_NAME} size={16} />
            Local models…
          </MenuItem>
        )}
        <div className="flex items-center gap-1">
          <div className="min-w-0 flex-1">
            <MenuItem muted onClick={() => { closeMenu(); void openPicker() }}>
              <PlusIcon />
              Add provider…
            </MenuItem>
          </div>
          <Tooltip tip="Provider settings">
            <button
              type="button"
              onClick={() => { closeMenu(); requestSettingsRuntime(runtime); openSettingsAt('providers') }}
              aria-label="Provider settings"
              className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--adf-ui-text-subtle)] transition-colors hover:bg-[var(--adf-ui-surface-hover)] hover:text-[var(--adf-ui-text)]"
            >
              <GearIcon />
            </button>
          </Tooltip>
        </div>
      </Popover>
    </div>
  )
}

/** How many models a provider may list before the group gains a filter box. */
const MODEL_FILTER_THRESHOLD = 12

/**
 * The expanded provider's models: a filter box when the list is long, then a
 * scrolling list capped in height so the other providers stay in reach. The
 * current model is kept in the list even when the provider no longer reports
 * it (a template's pick, say) and scrolled into view on open. With no list
 * yet, a single "Default model" row carries the loading or error state.
 */
function ModelList({ provider, state, current, usingDefault, filter, onFilter, onPick }: {
  provider: { id: string; defaultModel?: string }
  state: { models?: string[]; loading?: boolean; error?: string } | undefined
  current: string | null
  usingDefault: boolean
  filter: string
  onFilter: (v: string) => void
  onPick: (model: string | null) => void
}) {
  const fetched = state?.models ?? []
  const all = useMemo(
    () => (current && fetched.length > 0 && !fetched.includes(current) ? [current, ...fetched] : fetched),
    [current, fetched]
  )
  const needle = filter.trim().toLowerCase()
  const shown = needle ? all.filter((m) => m.toLowerCase().includes(needle)) : all
  const listRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>('[aria-checked="true"]')
    el?.scrollIntoView({ block: 'nearest' })
  }, [provider.id, all.length])

  if (all.length === 0) {
    return (
      <Tooltip
        className="block"
        tip={state?.error
          ? `Could not list models: ${state.error}`
          : state?.loading
            ? 'Loading the model list.'
            : provider.defaultModel
              ? `Uses ${provider.defaultModel}, the provider's default model.`
              : "Uses the provider's default model."}
      >
        <MenuItem selected={usingDefault} onClick={() => onPick(null)}>
          <span className="min-w-0 flex-1 truncate pl-6">Default model</span>
          {state?.loading && <span className="shrink-0 text-[11px] text-[var(--adf-ui-text-subtle)]">loading…</span>}
        </MenuItem>
      </Tooltip>
    )
  }

  return (
    <div className="pb-1">
      {all.length > MODEL_FILTER_THRESHOLD && (
        <div className="px-2 pb-1 pt-0.5">
          <input
            autoFocus
            value={filter}
            onChange={(e) => onFilter(e.target.value)}
            placeholder={`Filter ${all.length} models`}
            aria-label="Filter models"
            className="h-6 w-full rounded-md border border-[var(--adf-ui-border)] bg-[var(--adf-ui-canvas)] px-2 text-[11.5px] text-[var(--adf-ui-text)] placeholder:text-[var(--adf-ui-text-subtle)] focus:border-[var(--adf-ui-accent)] focus:outline-none"
          />
        </div>
      )}
      <div ref={listRef} className="max-h-[240px] overflow-y-auto">
        {shown.length === 0 ? (
          <div className="px-2 py-1 pl-8 text-[12px] text-[var(--adf-ui-text-muted)]">No models match.</div>
        ) : (
          shown.map((mo) => (
            <MenuItem key={mo} selected={current === mo} onClick={() => onPick(mo)}>
              <span className="min-w-0 flex-1 truncate pl-6">{mo}</span>
              {mo === provider.defaultModel && <span className="shrink-0 text-[11px] text-[var(--adf-ui-text-subtle)]">default</span>}
            </MenuItem>
          ))
        )}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------------ */
/* Folder                                                                    */
/* ------------------------------------------------------------------------ */

function folderName(p: string): string {
  const parts = p.replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || p
}

/**
 * Where the next new agent's file goes: the agents folder by default, any
 * tracked folder from the menu, or one chosen with the native dialog. The
 * choice lasts for the session; the default itself is set in Settings.
 * The folders are `runtime`'s. The native dialog browses this computer only,
 * so another runtime offers its tracked folders and says where to add one.
 */
export function FolderPickerChip({ runtime }: { runtime: RuntimeId }) {
  const homeFolder = useAppStore((s) => s.homeFolder)
  const setHomeFolder = useAppStore((s) => s.setHomeFolder)
  const directories = useTrackedDirsStore((s) => selectTrackedSlice(s, runtime).directories)
  const [defaultFolder, setDefaultFolder] = useState<string | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const closeMenu = useCallback(() => setMenuOpen(false), [])

  useEffect(() => {
    let cancelled = false
    apiFor(runtime).getDefaultAgentsFolder().then((r) => { if (!cancelled) setDefaultFolder(r.path) }).catch(() => {})
    return () => { cancelled = true }
  }, [runtime])

  const current = homeFolder ?? defaultFolder
  const options = Array.from(new Set([defaultFolder, ...directories].filter((d): d is string => !!d)))

  const chooseOther = async () => {
    closeMenu()
    try {
      const r = await window.adfApi.pickDirectory()
      if (r.path) setHomeFolder(r.path)
    } catch { /* dialog dismissed */ }
  }

  return (
    <div className="relative min-w-0 max-w-[220px]">
      <Tooltip tip={current ?? 'Agents folder'} className="flex">
        <button
          type="button"
          onClick={() => setMenuOpen((v) => !v)}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={`Folder: ${current ? folderName(current) : 'agents folder'}`}
          className={chipClass}
        >
          <FolderIcon />
          <span className="truncate">{current ? folderName(current) : 'Agents folder'}</span>
          <Caret />
        </button>
      </Tooltip>
      <Popover open={menuOpen} onClose={closeMenu} align="right">
        {options.map((dir) => (
          <MenuItem key={dir} selected={dir === current} onClick={() => { setHomeFolder(dir === defaultFolder ? null : dir); closeMenu() }}>
            <FolderIcon />
            <span className="min-w-0 flex-1 truncate">{folderName(dir)}</span>
            {dir === defaultFolder && <span className="text-[11px] text-[var(--adf-ui-text-subtle)]">default</span>}
          </MenuItem>
        ))}
        {homeFolder && !options.includes(homeFolder) && (
          <MenuItem selected onClick={closeMenu}>
            <FolderIcon />
            <span className="min-w-0 flex-1 truncate">{folderName(homeFolder)}</span>
          </MenuItem>
        )}
        <MenuRule />
        {runtime === LOCAL_RUNTIME ? (
          <MenuItem muted onClick={() => { void chooseOther() }}>
            <FolderIcon />
            Choose folder…
          </MenuItem>
        ) : (
          <p className="max-w-[16rem] px-2.5 py-1.5 text-[11px] leading-snug text-[var(--adf-ui-text-subtle)]">
            To add a folder on {runtimeName(runtime)}, right-click its group in the sidebar and choose Track folder…
          </p>
        )}
      </Popover>
    </div>
  )
}

/* ------------------------------------------------------------------------ */
/* Icons                                                                     */
/* ------------------------------------------------------------------------ */

function PlusIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" className="shrink-0" aria-hidden>
      <path d="M12 5v14M5 12h14" />
    </svg>
  )
}

function GearIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0" aria-hidden>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
    </svg>
  )
}

function TemplateIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 text-[var(--adf-ui-text-muted)]" aria-hidden>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <path d="M3 9h18M9 21V9" />
    </svg>
  )
}

/** Amber caution mark, shown beside a template that carries a warning. */
function WarningTriangle() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 text-[var(--adf-ui-warning)]" aria-hidden>
      <path d="M12 4 2.5 20h19L12 4z" />
      <path d="M12 10v4M12 17.2v.01" />
    </svg>
  )
}

function FolderIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 text-[var(--adf-ui-text-muted)]" aria-hidden>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </svg>
  )
}
