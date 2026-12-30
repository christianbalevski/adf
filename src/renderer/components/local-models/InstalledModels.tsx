import { useState } from 'react'
import type { BenchmarkResult, LocalModel } from '../../../shared/types/local-models.types'
import { Button, IconButton } from '../ui'
import { ContextMenu, type ContextMenuItem } from '../common/ContextMenu'
import { useConfirm } from '../common/ConfirmDialog'
import { Tooltip } from '../common/Tooltip'
import { PageSection, StateDot } from '../settings/page-section'
import { reportFailure } from '../../stores/failure-notices.store'
import { REVEAL_IN_FOLDER_LABEL } from '../../utils/platform'
import { benchmarkModel, runLocalModels, saveLocalModelsSettings } from './local-models-state'
import { NO_TOOLS_NOTE, foundFolderText, formatSize, formatSpeed, isInstalled, marks, modelFacts, modelStatus } from './local-models-view'
import { ModelOptionsDialog } from './ModelOptionsDialog'
import { DownloadLine, Facts, Failure, FitLabel, ProgressBar, type LocalModelsPageContext } from './parts'

/** The models on the machine: downloads, and the files of added folders. */
export function InstalledModels({ page, onBrowse }: { page: LocalModelsPageContext; onBrowse: () => void }) {
  const { state } = page
  const [options, setOptions] = useState<string | null>(null)
  const [dialog, confirm] = useConfirm()
  const edited = state.models.find((m) => m.id === options)
  const total = state.models.reduce((sum, m) => sum + (m.sizeBytes ?? 0), 0)

  const remove = async (model: LocalModel) => {
    const freed = isInstalled(model) ? model.sizeBytes : model.progress?.doneBytes
    const yes = await confirm({
      title: `Delete ${model.name}`,
      body: `${freed ? `Frees ${formatSize(freed)}. ` : ''}Agents that use this model need another one, or a new download.`,
      confirmLabel: 'Delete',
      danger: true,
    })
    if (yes) void runLocalModels(page.api, model.id, 'model.delete', { model: model.id })
  }

  return (
    <>
      <PageSection id="models" title="Models" summary={state.models.length > 0 ? total > 0 ? `${state.models.length} · ${formatSize(total)}` : String(state.models.length) : undefined}>
        {state.models.length === 0 && (
          <div className="border-t border-[var(--adf-ui-separator)] px-4 py-8 text-center">
            <p className="text-[13px] font-medium text-[var(--adf-ui-text)]">No models yet</p>
            <p className="mt-1 text-[12px] leading-5 text-[var(--adf-ui-text-muted)]">Download a model, or add a folder of GGUF files in Settings.</p>
            <Button variant="primary" className="mt-3" onClick={onBrowse}>Browse</Button>
          </div>
        )}
        {state.models.length > 0 && (
          <ul>
            {state.models.map((model) => (
              <ModelRow key={model.id} page={page} model={model} onOptions={() => setOptions(model.id)} onDelete={() => void remove(model)} />
            ))}
          </ul>
        )}
      </PageSection>
      <FoundFolders page={page} />
      {edited && <ModelOptionsDialog key={edited.id} page={page} model={edited} onClose={() => setOptions(null)} />}
      {dialog}
    </>
  )
}

/** Model folders of other apps on the machine, one row each. */
export function FoundFolders({ page }: { page: LocalModelsPageContext }) {
  const { api, view, state } = page
  if (state.foundFolders.length === 0) return null
  return (
    <PageSection id="found" title="Found on this machine" help="Models are used where they are; nothing is copied or changed.">
      {state.foundFolders.map((found) => (
        <div key={found.path} className="flex items-center justify-between gap-4 border-t border-[var(--adf-ui-separator)] px-4 py-3">
          <div className="min-w-0">
            <p className="text-[13px] font-medium text-[var(--adf-ui-text)]">{foundFolderText(found)}</p>
            <p className="truncate text-[12px] leading-5 text-[var(--adf-ui-text-subtle)]" title={found.path}>{found.path}</p>
          </div>
          <Button size="compact" loading={!!view.busy.settings} aria-label={`Add ${found.app}`} onClick={() => void saveLocalModelsSettings(api, { folders: [...state.settings.folders, found.path] })}>Add</Button>
        </div>
      ))}
      {view.failures.settings && <div className="px-4 pb-3"><Failure page={page} target="settings" /></div>}
    </PageSection>
  )
}

function ModelRow({ page, model, onOptions, onDelete }: { page: LocalModelsPageContext; model: LocalModel; onOptions: () => void; onDelete: () => void }) {
  const { api, view, state } = page
  const busy = view.busy[model.id]
  const benchmark = view.benchmarks[model.id]
  const installed = isInstalled(model)
  const isDefault = page.defaultModel === model.id
  const run = (op: 'model.load' | 'model.unload' | 'model.pause') => void runLocalModels(api, model.id, op, { model: model.id })

  const main = model.status === 'downloading' ? { label: 'Pause', act: () => run('model.pause') }
    : model.status === 'paused' ? { label: 'Continue', act: () => page.download(model.id) }
    : model.status === 'loaded' || model.status === 'loading' ? { label: 'Unload', act: () => run('model.unload') }
    : { label: 'Load', act: () => run('model.load') }
  // A load is watched in the row, not on the button: Unload stops it.
  const waiting = !!busy && busy !== 'model.load' && busy !== 'model.options'

  const items: ContextMenuItem[] = [
    ...(installed ? [
      { label: 'Use for new agents', disabled: isDefault || !page.setDefaultModel, onSelect: () => page.setDefaultModel?.(model.id) },
      { label: 'Benchmark', disabled: !!busy, onSelect: () => void benchmarkModel(api, model.id) },
    ] : []),
    ...(installed && model.path ? [{ label: REVEAL_IN_FOLDER_LABEL, separatorBefore: true, onSelect: () => void api.revealInFolder(model.path!).catch((error: unknown) => reportFailure('Could not show the file', error)) }] : []),
    model.source === 'folder'
      ? { label: 'Delete', disabled: true, separatorBefore: !model.path, hint: 'Read from a folder. Delete the file there.', onSelect: () => {} }
      : { label: 'Delete', danger: true, separatorBefore: installed && !model.path, onSelect: onDelete },
  ]

  return (
    <li data-model={model.id} className="border-t border-[var(--adf-ui-separator)] px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <div className="min-w-[15rem] flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <Tooltip tip={model.source === 'folder' ? model.path ?? model.id : model.id} className="flex min-w-0"><h3 className="truncate text-[13px] font-medium text-[var(--adf-ui-text)]">{model.name}</h3></Tooltip>
            {isDefault && <span className="shrink-0 rounded bg-[var(--adf-ui-warning-subtle)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--adf-ui-warning)]">Default</span>}
          </div>
          <Facts items={[...modelFacts(model), ...marks(model.facts, model.vision)]} />
        </div>
        {/* On a phone the buttons come last, under the state. */}
        <div className="flex shrink-0 items-center gap-1.5 max-sm:order-last max-sm:mt-1 max-sm:w-full">
          <Button size="compact" className="min-w-[4.5rem]" loading={waiting} aria-label={`${main.label} ${model.name}`} onClick={main.act}>{main.label}</Button>
          {installed && <Button size="compact" aria-label={`Options for ${model.name}`} onClick={onOptions}>Options</Button>}
          <MoreMenu name={model.name} items={items} />
        </div>
        <div className="min-h-5 w-full">
          {!installed ? <DownloadLine model={model} engine={state.engine} />
            : model.status === 'loading' ? (
              <div className="space-y-1 pt-1">
                <ProgressBar share={model.loadProgress || undefined} label={`${model.name}: loading`} />
                <p className="text-[11px] leading-4 text-[var(--adf-ui-text-subtle)]">{modelStatus(model).label}</p>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                <StateDot tone={busy === 'model.benchmark' ? 'busy' : modelStatus(model).tone}>{busy === 'model.benchmark' ? 'Benchmark running' : modelStatus(model).label}</StateDot>
                {model.tokensPerSecond !== undefined && <span className="text-[12px] tabular-nums text-[var(--adf-ui-text-muted)]">{formatSpeed(model.tokensPerSecond)}</span>}
                <FitLabel fit={model.fit?.verdict === 'fits' ? undefined : model.fit} hardware={state.hardware} />
              </div>
            )}
          {benchmark && busy !== 'model.benchmark' && <BenchmarkLine result={benchmark} />}
          {installed && model.facts?.tools === false && <p className="mt-1 text-[12px] leading-5 text-[var(--adf-ui-warning)]">{NO_TOOLS_NOTE}</p>}
          {model.error && <p role="alert" className="mt-1 break-words text-[12px] leading-5 text-[var(--adf-ui-danger)]">{model.error}</p>}
          {view.failures[model.id] !== model.error && view.failures[model.id] && <div className="mt-2"><Failure page={page} target={model.id} /></div>}
        </div>
      </div>
    </li>
  )
}

function BenchmarkLine({ result }: { result: BenchmarkResult }) {
  return (
    <Facts items={[
      `Writes ${formatSpeed(result.tokensPerSecond)}`,
      `reads ${formatSpeed(result.promptPerSecond)}`,
      result.withoutSpeculative !== undefined && `${formatSpeed(result.withoutSpeculative)} without speculative decoding`,
    ]} />
  )
}

function MoreMenu({ name, items }: { name: string; items: ContextMenuItem[] }) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null)
  return (
    <>
      <IconButton
        aria-label={`More for ${name}`}
        aria-haspopup="menu"
        aria-expanded={at !== null}
        onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setAt({ x: r.right, y: r.bottom + 4 }) }}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="19" cy="12" r="1.8" /></svg>
      </IconButton>
      <ContextMenu position={at} items={items} onClose={() => setAt(null)} placement={{ x: 'end' }} label={`More for ${name}`} />
    </>
  )
}
