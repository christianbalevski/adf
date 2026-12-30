import { useState } from 'react'
import type { LocalDeviceMode, LocalModelsSettings as Settings } from '../../../shared/types/local-models.types'
import { Button, IconButton, SegmentedControl, Select, SettingsGroup, SettingsRow, Switch, TextInput } from '../ui'
import { CopyButton } from '../common/CopyButton'
import { InfoHint } from '../common/DocsLink'
import { CommitInput, checkWholeNumber } from '../settings/settings-inputs'
import { useSettingsSave } from '../settings/settings-save'
import { failureText, runLocalModels, saveLocalModelsSettings } from './local-models-state'
import { idleText, runsOnText } from './local-models-view'
import { Alert, Failure, type LocalModelsPageContext } from './parts'

const IDLE_CHOICES = [5, 15, 30, 60, 240, 0]
const DEVICE_LABELS: Record<LocalDeviceMode, string> = { auto: 'Automatic', gpu: 'GPU', cpu: 'CPU' }

/** Folders, limits, the engine, and the server other apps can use. */
export function LocalModelsSettings({ page, serverName, logOpen }: { page: LocalModelsPageContext; serverName: string | null; logOpen: boolean }) {
  const { api, view, state } = page
  const { settings, engine, hardware } = state
  const { track } = useSettingsSave()
  const save = (change: Partial<Omit<Settings, 'models'>>) => void track(saveLocalModelsSettings(api, change))
  const pick = async (): Promise<string | undefined> => (await api.pickDirectory())?.path ?? undefined
  const whole = (raw: string, min: number, max: number) => { const r = checkWholeNumber(raw, min, max); return r.ok ? null : r.error }
  const mostGb = Math.floor(hardware.maxBytes / 2 ** 30)
  const idle = IDLE_CHOICES.includes(settings.idleMinutes) ? IDLE_CHOICES : [settings.idleMinutes, ...IDLE_CHOICES]

  return (
    <div className="space-y-4">
      <SettingsGroup title="Files">
        <SettingsRow label="Folder" description={<Path>{state.modelsDir}</Path>}>
          <span className="flex items-center gap-1.5">
            <Button size="compact" onClick={() => void pick().then((modelsDir) => { if (modelsDir) save({ modelsDir }) })}>Choose…</Button>
            {settings.modelsDir && <Button size="compact" variant="ghost" onClick={() => save({ modelsDir: '' })}>Reset</Button>}
          </span>
        </SettingsRow>
        <SettingsRow separator label={<>More folders<InfoHint tip="GGUF files are read from these folders and never changed." /></>} description={settings.folders.length === 0 ? 'None' : undefined}>
          <Button size="compact" onClick={() => void pick().then((path) => { if (path && !settings.folders.includes(path)) save({ folders: [...settings.folders, path] }) })}>Add</Button>
        </SettingsRow>
        {settings.folders.map((folder) => (
          <div key={folder} className="flex items-center justify-between gap-3 px-4 pb-2.5">
            <Path>{folder}</Path>
            <IconButton aria-label={`Remove ${folder}`} onClick={() => save({ folders: settings.folders.filter((f) => f !== folder) })}>&times;</IconButton>
          </div>
        ))}
        <TokenRow page={page} />
      </SettingsGroup>

      <SettingsGroup title="Engine">
        <SettingsRow label="Local models" description="Off stops the engine, and agents cannot use local models.">
          <Switch label="Local models" checked={settings.enabled} onChange={(enabled) => save({ enabled })} />
        </SettingsRow>
        <SettingsRow separator label="Device" description={runsOnText(hardware)}>
          <SegmentedControl
            ariaLabel="Device"
            value={settings.device}
            options={(Object.keys(DEVICE_LABELS) as LocalDeviceMode[]).map((value) => ({ value, label: DEVICE_LABELS[value] }))}
            onChange={(device) => save({ device })}
          />
        </SettingsRow>
        <SettingsRow separator label={<>Loaded models<InfoHint tip="Models in memory at the same time. When one more is needed, the one unused for longest is unloaded." /></>}>
          <CommitInput aria-label="Loaded models" inputMode="numeric" value={String(settings.maxLoaded)} check={(raw) => whole(raw, 1, 16)} onCommit={(raw) => save({ maxLoaded: Number(raw) })} className="!w-20" />
        </SettingsRow>
        {settings.memoryLimitGb !== undefined && (
          <SettingsRow separator label={<>Memory limit<InfoHint tip="For all loaded models together, with their context and prompt cache. Idle models are unloaded to stay within it. Empty is automatic." /></>} description={`1 to ${mostGb} GB`}>
            <span className="flex items-center gap-1.5 text-[12px] text-[var(--adf-ui-text-muted)]">
              <CommitInput
                aria-label="Memory limit"
                inputMode="numeric"
                placeholder="Automatic"
                value={settings.memoryLimitGb ? String(settings.memoryLimitGb) : ''}
                check={(raw) => (raw.trim() === '' ? null : whole(raw, 1, mostGb))}
                onCommit={(raw) => save({ memoryLimitGb: Number(raw) })}
                className="!w-24"
              />
              GB
            </span>
          </SettingsRow>
        )}
        <SettingsRow separator label={<>Idle time<InfoHint tip="A model without requests for this long leaves memory. Keep loaded in its options overrides it." /></>}>
          <Select aria-label="Idle time" value={settings.idleMinutes} onChange={(e) => save({ idleMinutes: Number(e.target.value) })} className="!w-36">
            {idle.map((minutes) => <option key={minutes} value={minutes}>{idleText(minutes)}</option>)}
          </Select>
        </SettingsRow>
        <SettingsRow separator label={<>Parallel<InfoHint tip="Requests one model runs at the same time. Each uses its own context memory." /></>}>
          <CommitInput aria-label="Parallel" inputMode="numeric" value={String(settings.parallel)} check={(raw) => whole(raw, 1, 16)} onCommit={(raw) => save({ parallel: Number(raw) })} className="!w-20" />
        </SettingsRow>
        <SettingsRow separator label="Version" description={engine.version ? `llama.cpp ${engine.version}${engine.update ? `, ${engine.update.version} is available` : ''}` : 'Not installed'} error={view.failures.engine}>
          <Button size="compact" loading={view.busy.engine === 'engine.check'} onClick={() => void runLocalModels(api, 'engine', 'engine.check')}>Check</Button>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Server" description={`Other apps on ${serverName ?? 'this machine'} can use the models through the OpenAI API.`}>
        <SettingsRow label="Address" description={engine.status === 'running' ? undefined : 'Answers while the engine runs.'}>
          <span className="flex min-w-0 items-center gap-2">
            <code className="min-w-0 break-all text-[12px] text-[var(--adf-ui-text)]">{engine.url ?? `http://127.0.0.1:${settings.port}/v1`}</code>
            <CopyButton size="compact" text={engine.url ?? `http://127.0.0.1:${settings.port}/v1`} aria-label="Copy address" />
          </span>
        </SettingsRow>
        <KeyRow page={page} />
        <SettingsRow separator label={<>Port<InfoHint tip="When the port is in use, the engine takes a free one. Agents do not need this setting." /></>}>
          <CommitInput aria-label="Port" inputMode="numeric" value={String(settings.port)} check={(raw) => whole(raw, 1024, 65535)} onCommit={(raw) => save({ port: Number(raw) })} className="!w-24" />
        </SettingsRow>
      </SettingsGroup>

      <EngineLog key={String(logOpen)} page={page} open={logOpen} />
    </div>
  )
}

function Path({ children }: { children: string }) {
  return <span className="block min-w-0 break-all font-mono text-[12px] leading-5 text-[var(--adf-ui-text-muted)]">{children}</span>
}

/** The token is stored by the server and never read back. */
function TokenRow({ page }: { page: LocalModelsPageContext }) {
  const { api, view, state } = page
  const [token, setToken] = useState('')
  const send = (value: string) => void runLocalModels(api, 'token', 'token.set', { token: value }).then((r) => { if (r.ok) setToken('') })
  return (
    <SettingsRow
      separator
      label={<>Hugging Face token<InfoHint tip="Needed for gated models only. It is stored in the secret store of the server, not in settings." /></>}
      description={state.hasHfToken ? 'Stored' : undefined}
      error={view.failures.token}
    >
      <form className="flex items-center gap-1.5" onSubmit={(e) => { e.preventDefault(); if (token.trim()) send(token.trim()) }}>
        <TextInput type="password" autoComplete="off" aria-label="Hugging Face token" placeholder={state.hasHfToken ? 'Replace' : 'hf_…'} value={token} onChange={(e) => setToken(e.target.value)} className="!w-52" />
        {token.trim()
          ? <Button type="submit" loading={!!view.busy.token}>Save</Button>
          : state.hasHfToken && <Button variant="ghost" loading={!!view.busy.token} onClick={() => send('')}>Remove</Button>}
      </form>
    </SettingsRow>
  )
}

/** The key is asked for when needed, and only a client on the same machine gets it. */
function KeyRow({ page }: { page: LocalModelsPageContext }) {
  const [key, setKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const show = async () => {
    setBusy(true)
    setError(null)
    try {
      setKey((await page.api.localModels('engine.key')).key)
    } catch (err) {
      setError(failureText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <SettingsRow separator label={<>Key<InfoHint tip="Other apps send it as the API key. Agents get it on their own." /></>} error={error}>
      <span className="flex min-w-0 items-center gap-2">
        {key !== null && <code className="min-w-0 break-all text-[12px] text-[var(--adf-ui-text)]">{key}</code>}
        {key === null ? <Button size="compact" loading={busy} onClick={() => void show()}>Show</Button> : (
          <>
            <CopyButton size="compact" text={key} aria-label="Copy key" />
            <Button size="compact" variant="ghost" onClick={() => setKey(null)}>Hide</Button>
          </>
        )}
      </span>
    </SettingsRow>
  )
}

/** The error row's Log button leads here: in view, with the keyboard on it. */
const showLog = (el: HTMLDetailsElement | null): void => { el?.scrollIntoView({ block: 'center' }); el?.querySelector('summary')?.focus() }

function EngineLog({ page, open }: { page: LocalModelsPageContext; open: boolean }) {
  const [log, setLog] = useState<{ lines: string[]; error?: string } | null>(null)
  const read = async () => {
    try {
      setLog(await page.api.localModels('engine.log'))
    } catch (err) {
      setLog((now) => ({ lines: now?.lines ?? [], error: failureText(err) }))
    }
  }
  return (
    <section data-section="log" className="rounded-[var(--adf-ui-container-radius)] border border-hairline bg-[var(--adf-ui-surface)]">
      <details open={open} ref={open ? showLog : undefined} onToggle={(e) => { if (e.currentTarget.open) void read() }}>
        <summary className="cursor-pointer select-none px-4 py-3 text-[13px] font-semibold text-[var(--adf-ui-text)]">Log</summary>
        <div className="space-y-2 px-4 pb-4">
          {log?.error && <Alert>{log.error}</Alert>}
          {log && log.lines.length === 0 && !log.error && <p className="text-[12px] text-[var(--adf-ui-text-muted)]">Empty. The engine writes here when it runs.</p>}
          {log && log.lines.length > 0 && (
            <pre tabIndex={0} aria-label="Engine log" className="max-h-80 overflow-auto rounded-[var(--adf-ui-control-radius)] border border-[var(--adf-ui-separator)] bg-[var(--adf-ui-canvas)] p-3 font-mono text-[11px] leading-4 text-[var(--adf-ui-text-muted)]">{log.lines.join('\n')}</pre>
          )}
          <span className="flex gap-1.5">
            <Button size="compact" onClick={() => void read()}>Refresh</Button>
            {log && log.lines.length > 0 && <CopyButton size="compact" text={log.lines.join('\n')} />}
          </span>
        </div>
      </details>
      {page.view.failures.settings && <div className="px-4 pb-3"><Failure page={page} target="settings" /></div>}
    </section>
  )
}
