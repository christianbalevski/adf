// The two forms of /models: one model's options, and the settings of all
// local models. An empty or "automatic" field is left to the engine.

import { useState } from 'react'
import { Text } from 'ink'
import { useTheme } from '../app/theme'
import { Modal } from '../ui/Modal'
import { Form, type FieldSpec, type FormValues } from '../views/loops/Form'
import * as textNs from '../../cli/models-text'
import { cjs } from '../interop'
import type { LocalModel, LocalModelOptions, LocalModelsSettings, LocalModelsState } from '../../../shared/types/local-models.types'

const { DEVICE_MODES, KV_CACHE_TYPES, readSetting, tokenCount, withOption } = cjs(textNs)

interface FormDialogProps {
  title: string
  fields: FieldSpec[]
  initial: FormValues
  /** Throws what is wrong with one field. */
  read(key: string, value: string): void
  save(values: FormValues): Promise<string | null>
  back(): void
  width: number
  height: number
}

/** A form whose fields are checked one by one before anything is sent. */
function FormDialog({ title, fields, initial, read, save, back, width, height }: FormDialogProps) {
  const theme = useTheme()
  const [values, setValues] = useState(initial)
  const [errors, setErrors] = useState<Record<string, string | undefined>>({})
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const submit = async () => {
    const found: Record<string, string> = {}
    for (const [key, value] of Object.entries(values)) {
      if (typeof value !== 'string') continue
      try { read(key, value) } catch (err) { found[key] = err instanceof Error ? err.message : String(err) }
    }
    setErrors(found)
    if (Object.keys(found).length) return
    setBusy(true); setProblem(null)
    const failed = await save(values)
    if (failed === null) return
    setBusy(false); setProblem(failed)
  }
  return (
    <Modal title={title} width={width} hints={[{ keys: 'ctrl+s', label: 'save' }, { keys: 'tab', label: 'next' }, { keys: 'esc', label: 'back' }]}>
      <Form fields={fields} values={values} onChange={v => { setValues(v); setProblem(null) }} errors={errors} onSubmit={() => { void submit() }} onCancel={back} width={width - 4} height={Math.max(4, height - 9)} active={!busy} cancelLabel="go back" />
      {problem ? <Text color={theme.color.error} wrap="wrap">{theme.glyph.cross} {problem}</Text> : null}
    </Modal>
  )
}

const text = (values: FormValues, key: string): string => (typeof values[key] === 'string' ? values[key] as string : '')
const lines = (value: string): string[] => value.split('\n').map(l => l.trim()).filter(Boolean)

const AUTO = { value: '', label: 'automatic' }
const SWITCH = [AUTO, { value: 'on', label: 'on' }, { value: 'off', label: 'off' }]
const switched = (value: boolean | undefined): string => (value === undefined ? '' : value ? 'on' : 'off')

function advancedOf(value: string): NonNullable<LocalModelOptions['advanced']> {
  return lines(value).map(line => {
    const at = line.indexOf('=')
    if (at < 1) throw new Error(`Use name=value, not "${line}".`)
    return { key: line.slice(0, at).trim().replace(/^--/, ''), value: line.slice(at + 1).trim() }
  })
}

const OPTION_KEYS = ['context', 'kvCache', 'speculative', 'gpuLayers', 'vision'] as const

export function OptionsForm({ model, save, ...rest }: { model: LocalModel; save(options: LocalModelOptions): Promise<string | null>; back(): void; width: number; height: number }) {
  const o = model.options
  const fields: FieldSpec[] = [
    { kind: 'text', key: 'context', label: 'Context', placeholder: model.context ? `automatic (${tokenCount(model.context)})` : 'automatic', hint: 'Tokens each request can use, for example 32k' },
    { kind: 'choice', key: 'kvCache', label: 'KV cache', options: [AUTO, ...KV_CACHE_TYPES.map(t => ({ value: t, label: t }))], hint: 'A smaller type needs less memory' },
    { kind: 'choice', key: 'speculative', label: 'Speculative', options: SWITCH, hint: 'Faster writing, for a model that comes with a draft head' },
    { kind: 'text', key: 'gpuLayers', label: 'GPU layers', placeholder: 'automatic' },
    { kind: 'choice', key: 'vision', label: 'Vision', options: SWITCH, hidden: !model.vision },
    { kind: 'bool', key: 'keepLoaded', label: 'Keep loaded', hint: 'The idle time does not take it out of memory' },
    { kind: 'text', key: 'advanced', label: 'Advanced', multiline: true, rows: 4, placeholder: 'none', hint: 'llama-server options, one name=value on each line' },
  ]
  const optionsOf = (values: FormValues): LocalModelOptions => {
    const advanced = advancedOf(text(values, 'advanced'))
    const read = OPTION_KEYS.reduce<LocalModelOptions>((all, key) => withOption(all, key, text(values, key)), {})
    return { ...read, ...(values.keepLoaded ? { keepLoaded: true } : {}), ...(advanced.length ? { advanced } : {}) }
  }
  return (
    <FormDialog
      {...rest}
      title={`Options of ${model.name}`}
      fields={fields}
      initial={{
        context: tokenCount(o.context), kvCache: o.kvCache ?? '', speculative: switched(o.speculative), gpuLayers: o.gpuLayers === undefined ? '' : String(o.gpuLayers),
        vision: switched(o.vision), keepLoaded: o.keepLoaded ?? false, advanced: (o.advanced ?? []).map(a => `${a.key}=${a.value}`).join('\n'),
      }}
      read={(key, value) => { if (key === 'advanced') advancedOf(value); else withOption({}, key as typeof OPTION_KEYS[number], value) }}
      save={values => save(optionsOf(values))}
    />
  )
}

const NUMBERS = ['parallel', 'maxLoaded', 'memoryLimitGb', 'idleMinutes', 'port'] as const
type TextSetting = typeof NUMBERS[number] | 'modelsDir'

export interface SettingsChange {
  settings: Partial<Omit<LocalModelsSettings, 'models'>>
  /** Absent: the stored token stays. */
  token?: string
}

export function SettingsForm({ state, save, ...rest }: { state: LocalModelsState; save(change: SettingsChange): Promise<string | null>; back(): void; width: number; height: number }) {
  const s = state.settings
  const fields: FieldSpec[] = [
    { kind: 'bool', key: 'enabled', label: 'Local models' },
    { kind: 'choice', key: 'device', label: 'Device', options: DEVICE_MODES.map(d => ({ value: d, label: d === 'auto' ? 'automatic' : d.toUpperCase() })) },
    { kind: 'text', key: 'maxLoaded', label: 'Loaded models', hint: 'In memory at the same time' },
    { kind: 'text', key: 'parallel', label: 'Parallel', hint: 'Requests a model runs at the same time; each one takes memory' },
    { kind: 'text', key: 'memoryLimitGb', label: 'Memory limit', placeholder: 'automatic', hint: 'GB for all loaded models together' },
    { kind: 'text', key: 'idleMinutes', label: 'Idle minutes', hint: 'Without a request, before a model leaves memory; 0 is never' },
    { kind: 'text', key: 'port', label: 'Port' },
    { kind: 'text', key: 'modelsDir', label: 'Folder', hint: 'Where downloads are stored' },
    { kind: 'text', key: 'token', label: 'Token', mask: true, placeholder: state.hasHfToken ? 'stored' : 'none', hint: 'Hugging Face, for models with a licence to accept' },
    { kind: 'text', key: 'folders', label: 'More folders', multiline: true, rows: 4, placeholder: 'none', hint: 'With GGUF files, one on each line' },
  ]
  // As the form opened: `state` goes on changing under it.
  const [initial] = useState<FormValues>(() => ({
    enabled: s.enabled, device: s.device, maxLoaded: String(s.maxLoaded), parallel: String(s.parallel), idleMinutes: String(s.idleMinutes),
    memoryLimitGb: s.memoryLimitGb ? String(s.memoryLimitGb) : '',
    port: String(s.port), modelsDir: state.modelsDir, token: '', folders: s.folders.join('\n'),
  }))
  const isText = (key: string): key is TextSetting => key === 'modelsDir' || (NUMBERS as readonly string[]).includes(key)
  return (
    <FormDialog
      {...rest}
      title="Local model settings"
      fields={fields}
      initial={initial}
      read={(key, value) => { if (isText(key)) readSetting(key, value) }}
      save={values => {
        // Only what changed: another client may have changed the rest meanwhile.
        const settings: SettingsChange['settings'] = {}
        for (const key of Object.keys(values)) {
          if (values[key] === initial[key]) continue
          if (isText(key)) Object.assign(settings, readSetting(key, text(values, key)))
          else if (key === 'enabled') settings.enabled = values.enabled === true
          else if (key === 'device') settings.device = values.device as LocalModelsSettings['device']
          else if (key === 'folders') settings.folders = lines(text(values, 'folders'))
        }
        const token = text(values, 'token').trim()
        return save({ settings, ...(token ? { token } : {}) })
      }}
    />
  )
}
