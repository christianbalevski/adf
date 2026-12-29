import type { ProviderConfig } from '../../../shared/types/ipc.types'
import { LOCAL_PROVIDER_NAME, LOCAL_PROVIDER_PRESET } from '../../../shared/types/local-models.types'
import { BrandMark } from '../common/BrandMark'
import type { ProviderModalProps } from '../providers/ProviderModal'
import { ProviderSaveError } from '../providers/ProviderSaveError'
import { useSettingsApi, useSettingsRuntimeId } from '../settings/settings-runtime'
import { StateDot } from '../settings/page-section'
import { Button, Select } from '../ui'
import { runLocalModels, useCatalog, useLocalModels } from './local-models-state'
import { downloadChoice, engineStatus, formatSize, installedModels, localDefaultModel, localProviderDetail, marks, NO_TOOLS_NOTE } from './local-models-view'
import { openLocalModels } from './open-local-models'
import { Alert, DownloadControl, DownloadLine, Facts, Failure, FitLabel, type LocalModelsPageContext } from './parts'

const RECOMMENDED = { sort: 'recommended' } as const

/**
 * The built-in provider in the provider dialog: its state and the model
 * agents start on. It has no address, key or Remove. On the at-need sheet
 * (`onDone`) a machine without models offers the first recommended one.
 */
export function LocalProviderForm({ provider, isDefault, saveError, onUpdate, onMakeDefault, onClose, onDone, requireDefaultModel }: ProviderModalProps & { provider: ProviderConfig }) {
  const api = useSettingsApi()
  const runtimeId = useSettingsRuntimeId()
  const view = useLocalModels(api)
  const { state } = view
  const installed = installedModels(state)
  const model = localDefaultModel(provider.defaultModel, state)
  const status = state ? engineStatus(state.engine, state.settings.enabled) : null
  const toPage = () => { onClose(); openLocalModels(runtimeId) }
  const done = () => {
    if (model && model !== provider.defaultModel) onUpdate({ defaultModel: model })
    if (onDone) onDone(model)
    else onClose()
  }

  return (
    <div className="space-y-4">
      {saveError && <ProviderSaveError message={saveError} />}
      <div className="flex items-center gap-3">
        <BrandMark iconKey={LOCAL_PROVIDER_PRESET} label={LOCAL_PROVIDER_NAME} size={36} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px]">
            {status && <StateDot tone={status.tone}>{status.label}</StateDot>}
            {isDefault
              ? <span className="rounded bg-[var(--adf-ui-warning-subtle)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--adf-ui-warning)]">Default for new agents</span>
              : installed.length > 0 && <button type="button" onClick={onMakeDefault} className="text-[11px] text-[var(--adf-ui-accent)] underline-offset-2 hover:underline">Make default for new agents</button>}
          </div>
          <p className="mt-0.5 text-[11px] text-[var(--adf-ui-text-subtle)]">{localProviderDetail(state, provider.defaultModel)}</p>
        </div>
      </div>
      {view.error && <Alert>{view.error}</Alert>}
      {state && installed.length > 0 && (
        <label className="block">
          <span className="mb-0.5 block text-[11px] text-[var(--adf-ui-text-muted)]">Default model</span>
          <Select aria-label="Default model" value={model} onChange={(e) => onUpdate({ defaultModel: e.target.value })}>
            {installed.map((m) => <option key={m.id} value={m.id}>{m.name}{m.quant && !m.name.includes(m.quant) ? ` ${m.quant}` : ''}</option>)}
          </Select>
          <span className="mt-0.5 block text-[11px] text-[var(--adf-ui-text-subtle)]">{requireDefaultModel ?? 'Agents can pick another model; this is the starting point.'}</span>
          {installed.find((m) => m.id === model)?.facts?.tools === false && <span className="mt-0.5 block text-[11px] text-[var(--adf-ui-warning)]">{NO_TOOLS_NOTE}</span>}
        </label>
      )}
      {state && installed.length === 0 && (
        <FirstModel page={{ api, view, state, defaultModel: undefined, setDefaultModel: null, download: (id) => void runLocalModels(api, id, 'model.download', { model: id }), openSettings: toPage, openLog: toPage }} />
      )}
      <div className="flex items-center justify-between border-t border-[var(--adf-ui-separator)] pt-3">
        <Button variant="ghost" size="compact" onClick={toPage}>Manage models</Button>
        <Button variant="primary" onClick={done} disabled={!!requireDefaultModel && !model}>Done</Button>
      </div>
    </div>
  )
}

/** The model on its way, else the first recommended one that fits. */
function FirstModel({ page }: { page: LocalModelsPageContext }) {
  const { state } = page
  const list = useCatalog(page.api, RECOMMENDED)
  const underway = state.models[0]
  const entries = list?.entries ?? []
  const entry = (underway && entries.find((e) => e.repo === underway.repo)) ?? entries.find((e) => e.fit?.verdict === 'fits') ?? entries[0]
  const id = underway?.id ?? (entry && downloadChoice(entry))
  const name = underway?.name ?? entry?.name
  if (list?.error && !id) return <Alert>{list.error}</Alert>
  if (!id || !name) return <p role="status" className="text-[12px] text-[var(--adf-ui-text-subtle)]">{list && !list.loading ? 'No models yet. Local models has a search.' : 'Loading models'}</p>
  return (
    <div className="space-y-2 rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-border)] px-3 py-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-[12rem] flex-1">
          <p className="text-[13px] font-medium text-[var(--adf-ui-text)]">{name}</p>
          {!underway && entry?.description && <p className="text-[12px] leading-5 text-[var(--adf-ui-text-muted)]">{entry.description}</p>}
          <Facts items={[id.split(':')[1], entry?.sizeBytes ? formatSize(entry.sizeBytes) : null, ...marks(entry?.facts, !!entry?.vision)]} className="!text-[var(--adf-ui-text-subtle)]" />
        </div>
        <span className="flex items-center gap-3">
          <FitLabel fit={underway?.fit ?? entry?.fit} hardware={state.hardware} />
          <DownloadControl page={page} model={id} name={name} primary />
        </span>
      </div>
      <DownloadLine model={underway} engine={state.engine} />
      {underway?.error && <Alert>{underway.error}</Alert>}
      <Failure page={page} target={id} />
    </div>
  )
}
