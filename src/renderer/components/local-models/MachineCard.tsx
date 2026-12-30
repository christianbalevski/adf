import { Button } from '../ui'
import { StateDot } from '../settings/page-section'
import { runLocalModels, saveLocalModelsSettings } from './local-models-state'
import { engineStatus, formatMemory, formatSize, machineText, runsOnText } from './local-models-view'
import { Alert, Failure, Transfer, type LocalModelsPageContext } from './parts'

/** The machine models run on, and the engine: its state, its one action, an update, a failure with what to do next. */
export function MachineCard({ page, serverName }: { page: LocalModelsPageContext; serverName: string | null }) {
  const { api, view, state } = page
  const { engine, hardware, settings } = state
  const status = engineStatus(engine, settings.enabled)
  const busy = view.busy.engine
  const loaded = state.models.filter((m) => m.status === 'loaded')
  const inUse = loaded.reduce((sum, m) => sum + (m.fit?.bytes ?? m.sizeBytes ?? 0), 0)

  const action = !settings.enabled
    ? <Button size="compact" onClick={() => void saveLocalModelsSettings(api, { enabled: true })}>Turn on</Button>
    : engine.status === 'not-installed'
      ? <Button size="compact" loading={busy === 'engine.install'} onClick={() => void runLocalModels(api, 'engine', 'engine.install', {})}>Install</Button>
      : engine.status === 'stopped' || engine.status === 'failed'
        ? <Button size="compact" loading={busy === 'engine.start'} onClick={() => void runLocalModels(api, 'engine', 'engine.start')}>Start</Button>
        : engine.status === 'running' || engine.status === 'starting'
          ? <Button size="compact" loading={busy === 'engine.stop'} onClick={() => void runLocalModels(api, 'engine', 'engine.stop')}>Stop</Button>
          : null

  const line = !settings.enabled ? 'Agents cannot use local models while this is off.'
    : engine.status === 'not-installed' ? `The first download installs it too${engine.downloadBytes ? `, ${formatSize(engine.downloadBytes)}` : ''}.`
    : engine.status === 'stopped' ? 'Starts when an agent uses a model.'
    : engine.status === 'running' && loaded.length > 0 ? `${loaded.length} ${loaded.length === 1 ? 'model' : 'models'} loaded, about ${formatMemory(inUse)}.`
    : engine.status === 'running' && !state.models.some((m) => m.status === 'loading') ? 'A model loads when an agent uses it.'
    : null

  return (
    <section data-section="machine" className="rounded-[var(--adf-ui-container-radius)] border border-hairline bg-[var(--adf-ui-surface)]">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 px-4 py-3.5">
        <div className="min-w-[14rem] flex-1">
          <h2 className="text-[13px] font-semibold text-[var(--adf-ui-text)]">{machineText(hardware)}</h2>
          <p className="mt-0.5 text-[12px] leading-5 text-[var(--adf-ui-text-muted)]">{runsOnText(hardware)}</p>
          {serverName && <p className="text-[12px] leading-5 text-[var(--adf-ui-text-muted)]">Models run on {serverName}.</p>}
        </div>
        <div className="flex min-w-0 items-center gap-3">
          <div className="min-w-0 sm:text-right" role="status" aria-label="Engine">
            <StateDot tone={status.tone}>{status.label}</StateDot>
            {line && <p className="max-w-[20rem] text-[12px] leading-5 text-[var(--adf-ui-text-subtle)]">{line}</p>}
          </div>
          {action}
        </div>
      </div>
      {(engine.status === 'installing' || engine.pending || engine.error || view.failures.engine || engine.update || engine.portTaken) && (
        <div className="space-y-2 border-t border-[var(--adf-ui-separator)] px-4 py-3">
          {engine.status === 'installing' && <Transfer progress={engine.progress} label="Engine download" note={`llama.cpp ${engine.pinnedVersion}`} />}
          {engine.pending && <p role="status" className="text-[12px] leading-5 text-[var(--adf-ui-text-muted)]">The new settings apply when the current request ends.</p>}
          {engine.error && (
            <Alert actions={engine.version && <button type="button" className="shrink-0 underline underline-offset-2" onClick={page.openLog}>Log</button>}>{engine.error}</Alert>
          )}
          {view.failures.engine !== engine.error && <Failure page={page} target="engine" />}
          {engine.portTaken && engine.status === 'running' && (
            <p className="text-[12px] leading-5 text-[var(--adf-ui-text-muted)]">Port {settings.port} is in use. The engine took another one; its address is in Settings.</p>
          )}
          {engine.update && engine.status !== 'installing' && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="min-w-0 text-[12px] leading-5 text-[var(--adf-ui-text-muted)]">
                llama.cpp {engine.update.version} is available, {formatSize(engine.update.downloadBytes)}.
                {!engine.update.tested && ` This version of ADF is tested with ${engine.pinnedVersion}.`}
              </p>
              <Button size="compact" loading={busy === 'engine.install'} onClick={() => void runLocalModels(api, 'engine', 'engine.install', { version: engine.update?.version })}>Update</Button>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
