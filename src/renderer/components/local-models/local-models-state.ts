import { useCallback, useSyncExternalStore } from 'react'
import type { AdfApi } from '../../../preload/api'
import type {
  BenchmarkResult, CatalogDetail, CatalogEntry, CatalogSort, LocalModelsArgs, LocalModelsOp, LocalModelsResult, LocalModelsSettings, LocalModelsState,
} from '../../../shared/types/local-models.types'
import { invalidateProviderModels } from '../../hooks/useProviderModels'

/**
 * The local models of each runtime, one entry per adfApi surface. The state
 * is polled while a component uses it: every second while something changes
 * (a download, an install, a model that loads), every SLOW_MS otherwise,
 * never while the window is hidden.
 */

const TICK_MS = 1_000
const SLOW_MS = 5_000

export interface CatalogList {
  entries: CatalogEntry[]
  cursor?: string
  loading: boolean
  error?: string
}

export interface CatalogDetailView {
  detail?: CatalogDetail
  loading: boolean
  error?: string
}

export interface LocalModelsView {
  /** Null until the first answer. */
  state: LocalModelsState | null
  /** Why the last read failed; the last state stays. */
  error?: string
  /** What runs now: a model id, `engine`, `settings` or `token`. */
  busy: Readonly<Record<string, LocalModelsOp | undefined>>
  /** The last failure of each target, until its next operation. */
  failures: Readonly<Record<string, string | undefined>>
  benchmarks: Readonly<Record<string, BenchmarkResult | undefined>>
  catalog: Readonly<Record<string, CatalogList | undefined>>
  details: Readonly<Record<string, CatalogDetailView | undefined>>
}

interface Entry {
  view: LocalModelsView
  /** The last state as text: an unchanged answer does not render again. */
  text: string
  listeners: Set<() => void>
  timer: ReturnType<typeof setInterval> | null
  reading: boolean
  readAt: number
  /** Ticks that read without waiting for SLOW_MS: a request just sent takes a moment to reach the engine. */
  eager: number
  /** Operations finished: a read that started before one is older than its answer, and dropped. */
  epoch: number
  onVisible: () => void
}

const NOTHING: LocalModelsView = { state: null, busy: {}, failures: {}, benchmarks: {}, catalog: {}, details: {} }

const entries = new WeakMap<object, Entry>()

function entryOf(api: AdfApi): Entry {
  let entry = entries.get(api)
  if (!entry) {
    const created: Entry = { view: NOTHING, text: '', listeners: new Set(), timer: null, reading: false, readAt: 0, eager: 0, epoch: 0, onVisible: () => { if (!document.hidden) void readLocalModels(api) } }
    entries.set(api, created)
    entry = created
  }
  return entry
}

function patch(entry: Entry, next: Partial<LocalModelsView>): void {
  entry.view = { ...entry.view, ...next }
  for (const listener of entry.listeners) listener()
}

/** The sentence of a refusal, without Electron's wrapper. */
export function failureText(err: unknown): string {
  const raw = err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string' ? (err as { message: string }).message : String(err)
  return raw.replace(/^Error invoking remote method '[^']*':\s*/, '').replace(/^(Daemon|LocalModels)?Error:\s*/, '') || 'The server did not answer.'
}

/** Something is on its way: the state is read again after a second. */
export function isChanging(state: LocalModelsState): boolean {
  return state.engine.status === 'installing' || state.engine.status === 'starting'
    || state.models.some((m) => m.status === 'downloading' || m.status === 'loading' || m.waitsForMemory || m.promptProgress !== undefined)
}

/** The ids agents can use now. */
function runnable(state: LocalModelsState | null): string {
  return state ? state.models.filter((m) => m.status !== 'downloading' && m.status !== 'paused').map((m) => m.id).join('\n') : ''
}

function accept(entry: Entry, state: LocalModelsState): void {
  entry.readAt = Date.now()
  const text = JSON.stringify(state)
  if (text === entry.text && !entry.view.error) return
  const before = entry.view.state
  entry.text = text
  patch(entry, { state, error: undefined })
  if (before && runnable(before) !== runnable(state)) invalidateProviderModels()
}

export async function readLocalModels(api: AdfApi): Promise<void> {
  const entry = entryOf(api)
  if (entry.reading) return
  entry.reading = true
  const { epoch } = entry
  try {
    const state = await api.localModels('state')
    if (entry.epoch === epoch && !entry.view.busy.settings) accept(entry, state)
  } catch (err) {
    entry.readAt = Date.now()
    const error = failureText(err)
    if (entry.view.error !== error) patch(entry, { error })
  } finally {
    entry.reading = false
  }
}

function subscribe(api: AdfApi, listener: () => void): () => void {
  const entry = entryOf(api)
  entry.listeners.add(listener)
  // For each new follower, not only the first: the status line of a turn joins the context gauge.
  entry.eager = SLOW_MS / TICK_MS
  void readLocalModels(api)
  if (entry.timer === null) {
    entry.timer = setInterval(() => {
      if (document.hidden) return
      const eager = entry.eager-- > 0
      const { state, busy } = entry.view
      const changing = (state && isChanging(state)) || Object.values(busy).some(Boolean)
      if (eager || changing || Date.now() - entry.readAt >= SLOW_MS) void readLocalModels(api)
    }, TICK_MS)
    document.addEventListener('visibilitychange', entry.onVisible)
  }
  return () => {
    entry.listeners.delete(listener)
    if (entry.listeners.size > 0 || entry.timer === null) return
    clearInterval(entry.timer)
    entry.timer = null
    document.removeEventListener('visibilitychange', entry.onVisible)
  }
}

/** The local models of the runtime `api` reaches. `enabled: false`: nothing is read. */
export function useLocalModels(api: AdfApi | undefined, enabled = true): LocalModelsView {
  const on = enabled && typeof api?.localModels === 'function' ? api : undefined
  return useSyncExternalStore(
    useCallback((listener: () => void) => (on ? subscribe(on, listener) : () => {}), [on]),
    () => (on ? entryOf(on).view : NOTHING),
    () => NOTHING,
  )
}

type Outcome<Op extends LocalModelsOp> = { ok: true; result: LocalModelsResult<Op> } | { ok: false; error: string }

/**
 * Run one operation. While it runs `busy[target]` names it; a refusal is
 * kept in `failures[target]`. An answer that is a state is taken at once.
 */
export async function runLocalModels<Op extends LocalModelsOp>(api: AdfApi, target: string, op: Op, ...args: LocalModelsArgs<Op> extends undefined ? [] : [LocalModelsArgs<Op>]): Promise<Outcome<Op>> {
  const entry = entryOf(api)
  patch(entry, { busy: { ...entry.view.busy, [target]: op }, failures: { ...entry.view.failures, [target]: undefined } })
  try {
    const result = await api.localModels(op, ...args)
    entry.epoch++
    if (result && typeof result === 'object' && 'engine' in result && 'models' in result) accept(entry, result)
    return { ok: true, result }
  } catch (err) {
    const error = failureText(err)
    patch(entry, { failures: { ...entry.view.failures, [target]: error } })
    return { ok: false, error }
  } finally {
    patch(entry, { busy: { ...entry.view.busy, [target]: undefined } })
  }
}

export function clearFailure(api: AdfApi, target: string): void {
  const entry = entryOf(api)
  patch(entry, { failures: { ...entry.view.failures, [target]: undefined } })
}

/** Save settings: shown at once, put back when refused. The fit of catalog files depends on some of them, so the catalog is read again. */
export async function saveLocalModelsSettings(api: AdfApi, change: Partial<Omit<LocalModelsSettings, 'models'>>): Promise<{ ok: true } | { ok: false; error: string }> {
  const entry = entryOf(api)
  const before = entry.view.state
  if (before) patch(entry, { state: { ...before, settings: { ...before.settings, ...change } } })
  entry.text = ''
  const outcome = await runLocalModels(api, 'settings', 'settings.update', change)
  if (outcome.ok) {
    if ('device' in change || 'parallel' in change || 'memoryLimitGb' in change) patch(entry, { catalog: {}, details: {} })
    return { ok: true }
  }
  if (before) patch(entry, { state: before })
  return outcome
}

export async function benchmarkModel(api: AdfApi, model: string): Promise<void> {
  const outcome = await runLocalModels(api, model, 'model.benchmark', { model })
  if (outcome.ok) {
    const entry = entryOf(api)
    patch(entry, { benchmarks: { ...entry.view.benchmarks, [model]: outcome.result } })
    void readLocalModels(api)
  }
}

// ---- Catalog ----------------------------------------------------------------

export type CatalogView = { sort: 'recommended' } | { sort: CatalogSort; query: string }

export function catalogKey(view: CatalogView): string {
  return view.sort === 'recommended' ? 'recommended' : `${view.sort}\n${view.query}`
}

/** Read the list of `view`, or its next page (`more`). */
export async function readCatalog(api: AdfApi, view: CatalogView, more = false): Promise<void> {
  const entry = entryOf(api)
  const key = catalogKey(view)
  const have = entry.view.catalog[key]
  if (have?.loading) return
  const set = (list: CatalogList) => patch(entry, { catalog: { ...entry.view.catalog, [key]: list } })
  const kept = more && have ? have.entries : []
  set({ entries: kept, cursor: more ? have?.cursor : undefined, loading: true })
  try {
    const page = view.sort === 'recommended'
      ? await api.localModels('catalog.tested')
      : await api.localModels('catalog.search', { ...(view.query ? { query: view.query } : {}), sort: view.sort, ...(more && have?.cursor ? { cursor: have.cursor } : {}) })
    // A page can repeat an entry of the last one when the order moved in between.
    const seen = new Set(kept.map((e) => e.repo))
    set({ entries: [...kept, ...page.entries.filter((e) => !seen.has(e.repo))], cursor: page.cursor, loading: false })
  } catch (err) {
    set({ entries: kept, cursor: more ? have?.cursor : undefined, loading: false, error: failureText(err) })
  }
}

/** The list of `view`; read when first shown. */
export function useCatalog(api: AdfApi, view: CatalogView): CatalogList | undefined {
  const key = catalogKey(view)
  const { sort } = view
  const query = view.sort === 'recommended' ? '' : view.query
  return useSyncExternalStore(
    useCallback((listener: () => void) => {
      const entry = entryOf(api)
      const read = () => { if (!entry.view.catalog[key]) void readCatalog(api, sort === 'recommended' ? { sort } : { sort, query }) }
      const heard = () => { listener(); read() }
      entry.listeners.add(heard)
      read()
      return () => { entry.listeners.delete(heard) }
    }, [api, key, sort, query]),
    () => entryOf(api).view.catalog[key],
    () => undefined,
  )
}

export async function readDetail(api: AdfApi, repo: string): Promise<void> {
  const entry = entryOf(api)
  const have = entry.view.details[repo]
  if (have?.loading) return
  const set = (view: CatalogDetailView) => patch(entry, { details: { ...entry.view.details, [repo]: view } })
  set({ detail: have?.detail, loading: true })
  try {
    set({ detail: await api.localModels('catalog.detail', { repo }), loading: false })
  } catch (err) {
    set({ detail: have?.detail, loading: false, error: failureText(err) })
  }
}
