import { useId, useState } from 'react'
import type { CatalogDetail, CatalogEntry, CatalogFile, CatalogSort } from '../../../shared/types/local-models.types'
import { relativeTime } from '../../utils/relative-time'
import { Button, Select, TextInput } from '../ui'
import { DocsLink, InfoHint } from '../common/DocsLink'
import { PageSection } from '../settings/page-section'
import { catalogKey, readCatalog, readDetail, useCatalog, type CatalogView } from './local-models-state'
import { DRAFT_NAMES, NO_TOOLS_NOTE, downloadChoice, formatContext, formatCount, formatMemory, formatParameters, formatSize, isInstalled, marks, searchText } from './local-models-view'
import { Alert, DownloadControl, DownloadLine, Facts, Failure, FitLabel, type LocalModelsPageContext } from './parts'

const SORT_LABELS: Record<'recommended' | CatalogSort, string> = { recommended: 'Recommended', trending: 'Trending', downloads: 'Downloads', recent: 'Recent' }

/** Models to download: the recommended ones first, then a search of Hugging Face. */
export function BrowseModels({ page, view, onView }: { page: LocalModelsPageContext; view: CatalogView; onView: (view: CatalogView) => void }) {
  const { api, state } = page
  const list = useCatalog(api, view)
  const [query, setQuery] = useState(view.sort === 'recommended' ? '' : view.query)
  const [open, setOpen] = useState<string | null>(null)
  const recommended = view.sort === 'recommended'
  const none = !state.models.some(isInstalled)

  const toggle = (repo: string) => {
    const next = open === repo ? null : repo
    setOpen(next)
    if (next && !page.view.details[next]?.detail) void readDetail(api, next)
  }
  const sortBy = (sort: 'recommended' | CatalogSort) => onView(sort === 'recommended' ? { sort } : { sort, query: searchText(query) })

  return (
    <div className="space-y-3">
      <form
        role="search"
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          const text = searchText(query)
          setQuery(text)
          if (text || !recommended) onView({ sort: recommended ? 'trending' : view.sort, query: text })
        }}
      >
        <TextInput type="search" aria-label="Search Hugging Face" placeholder="Search Hugging Face" value={query} onChange={(e) => setQuery(e.target.value)} className="min-w-[12rem] flex-1 basis-48" />
        <Button type="submit">Search</Button>
        <Select aria-label="Sort" value={view.sort} onChange={(e) => sortBy(e.target.value as 'recommended' | CatalogSort)} className="!w-40">
          {(Object.keys(SORT_LABELS) as (keyof typeof SORT_LABELS)[]).map((sort) => <option key={sort} value={sort}>{SORT_LABELS[sort]}</option>)}
        </Select>
      </form>

      <PageSection
        id="catalog"
        title={recommended ? 'Recommended' : view.query ? `Hugging Face: ${view.query}` : 'Hugging Face'}
        summary={state.freeDiskBytes !== undefined ? `${formatSize(state.freeDiskBytes)} free` : undefined}
      >
        {list?.error && <div className="border-t border-[var(--adf-ui-separator)] px-4 py-3"><Alert actions={<button type="button" className="shrink-0 underline underline-offset-2" onClick={() => void readCatalog(api, view)}>Retry</button>}>{list.error}</Alert></div>}
        {list && list.entries.length > 0 && (
          <ul key={catalogKey(view)}>
            {list.entries.map((entry, i) => (
              <EntryRow key={entry.repo} page={page} entry={entry} primary={recommended && none && i === 0} open={open === entry.repo} onToggle={() => toggle(entry.repo)} />
            ))}
          </ul>
        )}
        {(!list || list.loading) && <Loading rows={list?.entries.length ? 1 : 5} />}
        {list && !list.loading && !list.error && list.entries.length === 0 && (
          <p className="border-t border-[var(--adf-ui-separator)] px-4 py-8 text-center text-[12px] text-[var(--adf-ui-text-muted)]">No GGUF models match.</p>
        )}
        {list?.cursor && !list.loading && (
          <div className="border-t border-[var(--adf-ui-separator)] px-4 py-3 text-center"><Button size="compact" onClick={() => void readCatalog(api, view, true)}>More</Button></div>
        )}
      </PageSection>
    </div>
  )
}

function Loading({ rows }: { rows: number }) {
  return (
    <div role="status" aria-label="Loading models">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="border-t border-[var(--adf-ui-separator)] px-4 py-3.5" aria-hidden="true">
          <div className="h-3 w-48 animate-pulse rounded bg-[var(--adf-ui-separator)]" />
          <div className="mt-2.5 h-2.5 w-72 max-w-full animate-pulse rounded bg-[var(--adf-ui-separator)]" />
        </div>
      ))}
    </div>
  )
}

function EntryRow({ page, entry, primary, open, onToggle }: { page: LocalModelsPageContext; entry: CatalogEntry; primary: boolean; open: boolean; onToggle: () => void }) {
  const { state, view } = page
  const panel = useId()
  const loaded = view.details[entry.repo]
  const choice = downloadChoice(entry)
  const have = choice ? state.models.find((m) => m.id === choice) : undefined
  // Search rows have no choice of their own; what is on the machine still shows.
  const other = choice ? undefined : state.models.find((m) => m.repo === entry.repo)
  const facts = loaded?.detail?.facts ?? entry.facts
  const size = have?.sizeBytes ?? entry.sizeBytes
  return (
    <li data-repo={entry.repo} className="border-t border-[var(--adf-ui-separator)]">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
        <button type="button" aria-expanded={open} aria-controls={panel} onClick={onToggle} className="group/entry flex min-w-[15rem] flex-1 items-start gap-2 rounded text-left">
          <svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true" className={`mt-1.5 shrink-0 text-[var(--adf-ui-text-subtle)] transition-transform motion-reduce:transition-none ${open ? 'rotate-90' : ''}`}>
            <path d="m4.5 2.5 3.5 3.5-3.5 3.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span className="min-w-0">
            <span className="block truncate text-[13px] font-medium text-[var(--adf-ui-text)] group-hover/entry:text-[var(--adf-ui-accent)]">
              {entry.name} <span className="font-normal text-[var(--adf-ui-text-subtle)]">{entry.owner}</span>
            </span>
            {entry.description && <span className="block text-[12px] leading-5 text-[var(--adf-ui-text-muted)]">{entry.description}</span>}
            <Facts items={[
              facts.parameterCount ? formatParameters(facts.parameterCount) : null,
              choice?.split(':')[1],
              size ? formatSize(size) : null,
              facts.contextLength ? `up to ${formatContext(facts.contextLength)} context` : null,
              ...marks(facts, entry.vision),
              entry.gated && 'Gated',
              !entry.tested && entry.downloads !== undefined && `${formatCount(entry.downloads)} downloads`,
              !entry.tested && entry.updatedAt && `updated ${relativeTime(Date.parse(entry.updatedAt), Date.now())}`,
            ]} className="!text-[var(--adf-ui-text-subtle)]" />
          </span>
        </button>
        <div className="flex shrink-0 items-center gap-3 pl-[18px]">
          <FitLabel fit={entry.fit ?? loaded?.detail?.fit} hardware={state.hardware} />
          {choice ? <DownloadControl page={page} model={choice} name={entry.name} primary={primary} className="min-w-[5.5rem]" />
            : other ? <DownloadControl page={page} model={other.id} name={other.name} className="min-w-[5.5rem]" />
            : <Button size="compact" className="min-w-[5.5rem]" aria-label={`Files of ${entry.name}`} onClick={onToggle}>Files</Button>}
        </div>
      </div>
      {!open && (have ?? other) && !isInstalled((have ?? other)!) && <div className="px-4 pb-3 pl-[34px]"><DownloadLine model={have ?? other} engine={state.engine} /></div>}
      {choice && !open && <div className="px-4 pb-3 pl-[34px] empty:hidden"><Failure page={page} target={choice} /></div>}
      <div id={panel} hidden={!open} className="px-4 pb-4 pl-[34px]">
        {open && <Detail page={page} entry={entry} />}
      </div>
    </li>
  )
}

/** The files of a repository with their size and fit, and what to know before downloading. */
function Detail({ page, entry }: { page: LocalModelsPageContext; entry: CatalogEntry }) {
  const loaded = page.view.details[entry.repo]
  const detail = loaded?.detail
  if (!detail) {
    if (loaded?.error) return <Alert actions={<button type="button" className="shrink-0 underline underline-offset-2" onClick={() => void readDetail(page.api, entry.repo)}>Retry</button>}>{loaded.error}</Alert>
    return <p role="status" className="py-2 text-[12px] text-[var(--adf-ui-text-subtle)]">Loading files</p>
  }
  const drafts = detail.sidecars.filter((s) => s !== 'mmproj').map((s) => DRAFT_NAMES[s as keyof typeof DRAFT_NAMES])
  const onDisk = detail.files.some((f) => f.fit.bytes > 0 && f.fit.bytes < f.sizeBytes)
  return (
    <div className="space-y-3">
      {detail.facts.tools === false && <Note>{NO_TOOLS_NOTE}</Note>}
      {detail.gated && <Gated page={page} detail={detail} />}
      {detail.files.length === 0
        ? <p className="text-[12px] text-[var(--adf-ui-text-muted)]">This repository has no GGUF files the engine can read.</p>
        : (
          <ul className="overflow-hidden rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-separator)]">
            <li aria-hidden="true" className="flex items-center gap-3 px-3 py-1.5 text-[11px] text-[var(--adf-ui-text-subtle)] max-sm:hidden">
              <span className="flex-1">File</span>
              <span className="w-16 text-right">Size</span>
              <span className="w-20 text-right">Memory</span>
              <span className="w-[10.25rem]" />
            </li>
            {detail.files.map((file) => <FileRow key={file.model} page={page} file={file} name={detail.name} />)}
          </ul>
        )}
      {onDisk && <p className="text-[12px] leading-5 text-[var(--adf-ui-text-muted)]">Part of this model stays on disk, so it needs less memory than its size.</p>}
      <Facts items={[
        detail.licence && `Licence ${detail.licence}`,
        drafts.length > 0 && <>Speculative decoding {drafts.join(', ')}<InfoHint tip="A draft head is downloaded with the model and used from the start." /></>,
        detail.likes !== undefined && `${formatCount(detail.likes)} likes`,
        <DocsLink href={detail.url} label="Hugging Face" className="!text-[12px]" />,
      ]} />
    </div>
  )
}

function Note({ children }: { children: React.ReactNode }) {
  return <p className="rounded-[var(--adf-ui-control-radius)] bg-[var(--adf-ui-warning-subtle)] px-3 py-2 text-[12px] leading-5 text-[var(--adf-ui-warning)]">{children}</p>
}

function Gated({ page, detail }: { page: LocalModelsPageContext; detail: CatalogDetail }) {
  const { hasHfToken } = page.state
  return (
    <Note>
      Accept the licence on <DocsLink href={detail.url} label="Hugging Face" className="!text-[12px] !text-current underline" /> before downloading.
      {!hasHfToken && <> Then add your token in <button type="button" className="underline underline-offset-2" onClick={page.openSettings}>Settings</button>.</>}
    </Note>
  )
}

function FileRow({ page, file, name }: { page: LocalModelsPageContext; file: CatalogFile; name: string }) {
  const have = page.state.models.find((m) => m.id === file.model)
  const memory = file.fit.bytes > 0 ? formatMemory(file.fit.bytes) : null
  return (
    <li data-file={file.model} className="border-t border-[var(--adf-ui-separator)] px-3 py-2 first:border-t-0">
      <div className="flex items-center gap-3 text-[12px]">
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
          <span className="font-mono text-[var(--adf-ui-text)]">{file.quant}</span>
          {file.recommended && <span className="rounded bg-[var(--adf-ui-accent-subtle)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--adf-ui-accent)]">Recommended</span>}
          <span className="basis-full tabular-nums text-[var(--adf-ui-text-muted)] sm:hidden">{formatSize(file.sizeBytes)}{memory && <> <span className="whitespace-nowrap">{memory} memory</span></>}</span>
        </span>
        <span className="w-16 shrink-0 text-right tabular-nums text-[var(--adf-ui-text-muted)] max-sm:hidden"><span className="sr-only">Size </span>{formatSize(file.sizeBytes)}</span>
        <span className="w-20 shrink-0 text-right tabular-nums text-[var(--adf-ui-text-muted)] max-sm:hidden"><span className="sr-only">Memory </span>{memory ?? 'Unknown'}</span>
        <span className="w-16 shrink-0"><FitLabel fit={file.fit} hardware={page.state.hardware} /></span>
        <span className="flex w-[5.5rem] shrink-0 justify-end"><DownloadControl page={page} model={file.model} name={`${name} ${file.quant}`} primary={file.recommended && !have} className="w-full" /></span>
      </div>
      {have && !isInstalled(have) && <div className="mt-1.5"><DownloadLine model={have} engine={page.state.engine} /></div>}
      {page.view.failures[file.model] && <div className="mt-2"><Failure page={page} target={file.model} /></div>}
    </li>
  )
}
