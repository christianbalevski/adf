import type { AdfApi } from '../../../preload/api'
import type { FitVerdict, LocalHardware, LocalModel, LocalModelsState, ModelFit, TransferProgress } from '../../../shared/types/local-models.types'
import { Button } from '../ui'
import { StateDot } from '../settings/page-section'
import { Tooltip } from '../common/Tooltip'
import { clearFailure, runLocalModels, type LocalModelsView } from './local-models-state'
import { FIT_LABELS, fitTip, modelStatus, progressShare, progressText } from './local-models-view'

/** What every part of the Local models page works with. */
export interface LocalModelsPageContext {
  api: AdfApi
  view: LocalModelsView
  state: LocalModelsState
  /** The model new agents start on, when Local models is the default provider. */
  defaultModel: string | undefined
  /** Null while the runtime has no built-in provider entry. */
  setDefaultModel: ((model: string) => void) | null
  /** Start or continue a download; the engine is installed first when it is missing. */
  download: (model: string) => void
  openSettings: () => void
  /** Settings with the engine's log open. */
  openLog: () => void
}

/** A thin bar. `share` is 0–1; without one, the work has no measure and the bar only says that it runs. */
export function ProgressBar({ share, label }: { share: number | undefined; label: string }) {
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={share === undefined ? undefined : Math.round(share * 100)}
      className="h-1 w-full overflow-hidden rounded-full bg-[var(--adf-ui-separator)]"
    >
      <div
        className={`h-full rounded-full bg-[var(--adf-ui-accent)] ${share === undefined ? 'w-1/3 animate-pulse' : 'transition-[width] duration-700 ease-linear motion-reduce:transition-none'}`}
        style={share === undefined ? undefined : { width: `${share * 100}%` }}
      />
    </div>
  )
}

/** A transfer: its bar and its numbers, always two lines, so a row does not move while it runs. */
export function Transfer({ progress, label, note, paused = false }: { progress: TransferProgress | undefined; label: string; note?: string; paused?: boolean }) {
  return (
    <div className="space-y-1">
      <ProgressBar share={paused || (progress && progress.totalBytes > 0) ? progressShare(progress) : undefined} label={label} />
      <p className="truncate text-[11px] leading-4 tabular-nums text-[var(--adf-ui-text-subtle)]">{[note, progress ? progressText(progress) : null].filter(Boolean).join(' · ') || 'Starting'}</p>
    </div>
  )
}

const FIT_TONES: Record<FitVerdict, string> = {
  fits: 'text-[var(--adf-ui-success)]',
  slow: 'text-[var(--adf-ui-warning)]',
  'too-large': 'text-[var(--adf-ui-danger)]',
  unknown: 'text-[var(--adf-ui-text-subtle)]',
}

/** Fits, Slow or Too large; the numbers are in its tooltip. */
export function FitLabel({ fit, hardware }: { fit: ModelFit | undefined; hardware: LocalHardware }) {
  if (!fit || fit.verdict === 'unknown') return null
  return (
    <Tooltip tip={fitTip(fit, hardware)}>
      <span tabIndex={0} data-fit={fit.verdict} className={`cursor-default whitespace-nowrap rounded text-[12px] font-medium ${FIT_TONES[fit.verdict]}`}>{FIT_LABELS[fit.verdict]}</span>
    </Tooltip>
  )
}

/** Short facts on one line, separated by dots; a long one wraps between facts. */
export function Facts({ items, className = '' }: { items: React.ReactNode[]; className?: string }) {
  const shown = items.filter((item) => item !== null && item !== undefined && item !== false && item !== '')
  return (
    <p className={`flex flex-wrap items-center text-[12px] leading-5 text-[var(--adf-ui-text-muted)] ${className}`}>
      {shown.map((item, i) => (
        <span key={i} className="whitespace-nowrap">
          {item}
          {i < shown.length - 1 && <span aria-hidden="true" className="px-1.5 text-[var(--adf-ui-text-subtle)]">·</span>}
        </span>
      ))}
    </p>
  )
}

/** Why the last operation on `target` was refused. It stays until dismissed or until the next one. */
export function Failure({ page, target, children }: { page: Pick<LocalModelsPageContext, 'api' | 'view'>; target: string; children?: React.ReactNode }) {
  const error = page.view.failures[target]
  if (!error) return null
  return <Alert onDismiss={() => clearFailure(page.api, target)} actions={children}>{error}</Alert>
}

export function Alert({ children, actions, onDismiss }: { children: React.ReactNode; actions?: React.ReactNode; onDismiss?: () => void }) {
  return (
    <div role="alert" className="flex items-start gap-2 rounded-[var(--adf-ui-control-radius)] bg-[var(--adf-ui-danger-subtle)] px-3 py-2 text-[12px] leading-5 text-[var(--adf-ui-danger)]">
      <span className="min-w-0 flex-1 break-words">{children}</span>
      {actions}
      {onDismiss && <button type="button" onClick={onDismiss} aria-label="Dismiss" className="shrink-0 px-1 text-[14px] leading-5 opacity-70 hover:opacity-100">&times;</button>}
    </div>
  )
}

/** Download, or where the download is: the one control a catalog row and a file row share. */
export function DownloadControl({ page, model, name, primary = false, className = '' }: { page: LocalModelsPageContext; model: string; name: string; primary?: boolean; className?: string }) {
  const have = page.state.models.find((m) => m.id === model)
  const busy = !!page.view.busy[model]
  if (!have) {
    return <Button size="compact" variant={primary ? 'primary' : 'secondary'} className={className} loading={busy} onClick={() => page.download(model)} aria-label={`Download ${name}`}>Download</Button>
  }
  if (have.status === 'downloading') {
    return <Button size="compact" className={className} loading={busy} onClick={() => void runLocalModels(page.api, model, 'model.pause', { model })} aria-label={`Pause ${name}`}>Pause</Button>
  }
  if (have.status === 'paused') {
    return <Button size="compact" className={className} loading={busy} onClick={() => page.download(model)} aria-label={`Continue ${name}`}>Continue</Button>
  }
  return <StateDot tone="ok">Installed</StateDot>
}

/** The transfer line of a model that downloads or is paused; nothing otherwise. */
export function DownloadLine({ model, engine }: { model: LocalModel | undefined; engine: LocalModelsState['engine'] }) {
  if (!model || (model.status !== 'downloading' && model.status !== 'paused')) return null
  // The engine is installed first: its own numbers are in the card above.
  const note = model.status === 'paused' ? 'Paused' : engine.status === 'installing' && !model.progress?.doneBytes ? 'Installing the engine first' : undefined
  return <Transfer progress={model.progress} label={`${model.name}: ${modelStatus(model).label}`} note={note} paused={model.status === 'paused'} />
}
