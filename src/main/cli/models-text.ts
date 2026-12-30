/** Words, numbers and options of local models, as `adf models` and the terminal app's /models show and read them. */

import { modelMemory } from '../../shared/local-models/memory'
import type {
  EngineInfo, FitVerdict, GgufFacts, KvCacheType, LocalDeviceMode, LocalHardware, LocalModel, LocalModelOptions,
  LocalModelsSettings, LocalModelsState, TransferProgress,
} from '../../shared/types/local-models.types'

export const KV_CACHE_TYPES: KvCacheType[] = ['f16', 'q8_0', 'q4_0']
export const DEVICE_MODES: LocalDeviceMode[] = ['auto', 'gpu', 'cpu']

export const FIT_TEXT: Record<FitVerdict, string> = { fits: 'fits', slow: 'slow', 'too-large': 'too large', unknown: '' }

const BACKEND_TEXT: Record<LocalHardware['backend'], string> = { metal: 'Metal', vulkan: 'Vulkan', cpu: 'CPU' }

const short = (n: number): string => (n >= 100 ? n.toFixed(0) : n.toFixed(1).replace(/\.0$/, ''))

/** A file size, as Hugging Face and Finder count it (1 GB = 10^9 bytes). */
export function fileSize(bytes: number | undefined): string {
  if (!bytes) return ''
  return bytes >= 1e9 ? `${short(bytes / 1e9)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`
}

/** Memory, as computers are sold (1 GB = 2^30 bytes). */
export const memorySize = (bytes: number): string => `${short(bytes / 2 ** 30)} GB`

/** 32768 as `32k`; a number that is not a whole k stays as it is. */
export const tokenCount = (n: number | undefined): string => (!n ? '' : n % 1024 === 0 ? `${n / 1024}k` : String(n))

export const speedText = (tokensPerSecond: number | undefined): string => (tokensPerSecond ? `${short(tokensPerSecond)} tok/s` : '')

export const percent = (p: TransferProgress | undefined): string => (p?.totalBytes ? `${Math.floor((p.doneBytes / p.totalBytes) * 100)}%` : '')

/** `42%  2.1 GB of 5 GB  45 MB/s  1 min left` */
export function transferText(p: TransferProgress | undefined): string {
  if (!p?.totalBytes) return ''
  const seconds = p.bytesPerSecond ? (p.totalBytes - p.doneBytes) / p.bytesPerSecond : undefined
  const left = seconds === undefined ? '' : seconds < 60 ? 'less than a minute left' : seconds < 5400 ? `${Math.round(seconds / 60)} min left` : `${Math.round(seconds / 3600)} h left`
  return [percent(p), `${fileSize(p.doneBytes) || '0 MB'} of ${fileSize(p.totalBytes)}`, p.bytesPerSecond ? `${fileSize(p.bytesPerSecond)}/s` : '', left].filter(Boolean).join('  ')
}

export function modelStatus(model: LocalModel): string {
  switch (model.status) {
    case 'downloading':
    case 'paused': return [model.status, percent(model.progress)].filter(Boolean).join(' ')
    case 'loading': return ['loading', model.loadProgress ? `${Math.floor(model.loadProgress * 100)}%` : ''].filter(Boolean).join(' ')
    case 'unloaded': return 'not loaded'
    default: return model.status
  }
}

/** On disk and complete, so that agents can use it. */
export const isInstalled = (model: LocalModel): boolean => model.status !== 'downloading' && model.status !== 'paused'

export const features = (facts: GgufFacts, vision: boolean): string =>
  [facts.tools ? 'tools' : '', vision ? 'vision' : '', facts.reasoning ? 'reasoning' : ''].filter(Boolean).join(', ')

export function machineText(hw: LocalHardware): string {
  const gpus = hw.unifiedMemory ? [] : hw.gpus.filter(g => !g.integrated).map(g => `${g.name} ${memorySize(g.totalBytes)}`)
  return [hw.cpu, `${memorySize(hw.ramBytes)} memory`, ...gpus, BACKEND_TEXT[hw.backend], `${memorySize(hw.usableBytes)} for models`].join(', ')
}

/** `models 24 GB of 64 GB, system 40 GB of 128 GB` */
export function memoryText(state: LocalModelsState): string {
  const { usedBytes, mostBytes, short } = modelMemory(state)
  const { memory } = state
  return [
    `models ${usedBytes ? memorySize(usedBytes) : '0 GB'} of ${memorySize(mostBytes)}`,
    memory ? `system ${memorySize(memory.usedBytes)} of ${memorySize(memory.totalBytes)}` : '',
    short ? (memory?.high ? 'the system is short of memory' : 'over the limit') : '',
  ].filter(Boolean).join(', ')
}

export const PENDING_TEXT = 'The new settings apply when the current request ends.'

export function engineText(engine: EngineInfo): string {
  switch (engine.status) {
    case 'unsupported': return 'not available on this computer'
    case 'not-installed': return `not installed${engine.downloadBytes ? ` (${fileSize(engine.downloadBytes)}); the first download installs it` : ''}`
    case 'installing': return `installing ${transferText(engine.progress)}`.trim()
    case 'running': return `${engine.version ?? ''} running at ${engine.url ?? ''}`.trim()
    default: return [engine.version, engine.status].filter(Boolean).join(' ')
  }
}

// ---- Names ------------------------------------------------------------------

const lower = (text: string | undefined): string => (text ?? '').toLowerCase()
const tail = (text: string | undefined): string => (text ?? '').split('/').pop() ?? ''

/**
 * The entries a typed name means: the exact id, else a whole name (id, name,
 * repository, either without the owner), else a part of one. A part counts
 * only for a short name, never for a full id: "…:Q6_K" is not "…:Q6_K_L".
 * `whole`: no parts.
 */
export function matching<T>(items: T[], wanted: string, id: (item: T) => string, names: (item: T) => Array<string | undefined>, whole = false): T[] {
  const exact = items.filter(item => id(item) === wanted)
  if (exact.length) return exact
  const w = lower(wanted)
  const all = (item: T): string[] => [id(item), ...names(item)].filter((n): n is string => !!n).flatMap(n => [lower(n), lower(tail(n))])
  const named = items.filter(item => all(item).includes(w))
  if (named.length || whole || !w.trim() || /[/:]/.test(w)) return named
  return items.filter(item => all(item).some(n => n.includes(w)))
}

export const matchModels = (models: LocalModel[], wanted: string, whole = false): LocalModel[] => matching(models, wanted, m => m.id, m => [m.name, m.repo], whole)

/** The one installed or downloading model `wanted` names (`whole`: by its whole name); throws a sentence otherwise. */
export function findModel(models: LocalModel[], wanted: string, whole = false): LocalModel {
  const found = matchModels(models, wanted, whole)
  if (found.length === 1) return found[0]
  if (found.length > 1) throw new Error(`"${wanted}" names more than one model:\n${found.map(m => `  ${m.id}`).join('\n')}`)
  throw new Error(`No model "${wanted}" here.${models.length ? `\nModels:\n${models.map(m => `  ${m.id}`).join('\n')}` : ' No model is installed yet.'}`)
}

/** `owner/repo[:quant]` out of an id or a Hugging Face page address. */
export function repoAndQuant(input: string): { repo: string; quant?: string } {
  const plain = input.trim().replace(/^(?:https?:\/\/)?(?:www\.)?(?:huggingface\.co|hf\.co)\//i, '').replace(/[?#].*$/, '').replace(/\/(?:tree|blob|resolve)\/.*$/, '').replace(/\/$/, '')
  const at = plain.lastIndexOf(':')
  return at > plain.indexOf('/') && at > 0 ? { repo: plain.slice(0, at), quant: plain.slice(at + 1) } : { repo: plain }
}

// ---- Options and settings -----------------------------------------------------

/** What `auto` or an empty value means for an option: absent. */
const isAuto = (value: string): boolean => ['', 'auto', 'automatic'].includes(value.trim().toLowerCase())

export function readSwitch(label: string, value: string): boolean {
  const v = value.trim().toLowerCase()
  if (v === 'on' || v === 'true' || v === 'yes') return true
  if (v === 'off' || v === 'false' || v === 'no') return false
  throw new Error(`${label}: use on or off.`)
}

export function readWhole(label: string, value: string, min = 0): number {
  if (!/^\d+$/.test(value.trim()) || Number(value) < min) throw new Error(`${label}: use a whole number${min ? `, at least ${min}` : ''}.`)
  return Number(value)
}

/** `32k` or `32768`. */
export function readTokens(label: string, value: string): number {
  const m = /^(\d+)\s*(k?)$/i.exec(value.trim())
  if (!m || Number(m[1]) === 0) throw new Error(`${label}: use a number of tokens, for example 32k or 32768.`)
  return Number(m[1]) * (m[2] ? 1024 : 1)
}

export type OptionKey = Exclude<keyof LocalModelOptions, 'advanced'>

const READ_OPTION: { [K in OptionKey]: (value: string) => NonNullable<LocalModelOptions[K]> } = {
  context: v => readTokens('Context', v),
  kvCache: v => {
    const type = KV_CACHE_TYPES.find(t => t === v.trim().toLowerCase())
    if (!type) throw new Error(`KV cache: use ${KV_CACHE_TYPES.join(', ')} or auto.`)
    return type
  },
  speculative: v => readSwitch('Speculative', v),
  gpuLayers: v => readWhole('GPU layers', v),
  vision: v => readSwitch('Vision', v),
  keepLoaded: v => readSwitch('Keep loaded', v),
}

/** `options` with one of them changed; `auto` makes it automatic again. */
export function withOption(options: LocalModelOptions, key: OptionKey, value: string): LocalModelOptions {
  const { [key]: _, ...rest } = options
  return isAuto(value) ? rest : { ...rest, [key]: READ_OPTION[key](value) }
}

const onOff = (value: boolean | undefined): string => (value === undefined ? 'automatic' : value ? 'on' : 'off')

/** Label and value of every option, for a table or a form. */
export function optionRows(options: LocalModelOptions): Array<[string, string]> {
  return [
    ['Context', tokenCount(options.context) || 'automatic'],
    ['KV cache', options.kvCache ?? 'automatic'],
    ['Speculative', onOff(options.speculative)],
    ['GPU layers', options.gpuLayers === undefined ? 'automatic' : String(options.gpuLayers)],
    ['Vision', onOff(options.vision)],
    ['Keep loaded', onOff(options.keepLoaded ?? false)],
    ...(options.advanced ?? []).map((a): [string, string] => [a.key, a.value]),
  ]
}

export type SettingKey = Exclude<keyof LocalModelsSettings, 'models' | 'folders'>

const READ_SETTING: { [K in SettingKey]: (value: string) => LocalModelsSettings[K] } = {
  enabled: v => readSwitch('enabled', v),
  modelsDir: v => v.trim(),
  device: v => {
    const mode = DEVICE_MODES.find(d => d === v.trim().toLowerCase())
    if (!mode) throw new Error(`device: use ${DEVICE_MODES.join(', ')}.`)
    return mode
  },
  parallel: v => readWhole('parallel', v, 1),
  maxLoaded: v => readWhole('maxLoaded', v, 1),
  idleMinutes: v => readWhole('idleMinutes', v),
  memoryLimitGb: v => (isAuto(v) ? 0 : readWhole('memoryLimitGb', v.replace(/\s*gb$/i, ''))),
  port: v => {
    const port = readWhole('port', v, 1)
    if (port > 65535) throw new Error('port: use a number up to 65535.')
    return port
  },
}

export const SETTING_KEYS = Object.keys(READ_SETTING) as SettingKey[]

/** One setting from its text; `modelsDir` as an empty text is the default folder. */
export function readSetting(key: SettingKey, value: string): Partial<LocalModelsSettings> {
  return { [key]: READ_SETTING[key](value) }
}

/** What went wrong, for a person. A daemon without these routes answers 404 and no code. */
export function modelsProblem(err: unknown): string {
  const { status, body } = (err ?? {}) as { status?: number | null; body?: { code?: string } | null }
  if (status === 404 && !body?.code) return 'This daemon has no local models. Update ADF where the daemon runs, then restart the daemon.'
  return err instanceof Error ? err.message : String(err)
}
