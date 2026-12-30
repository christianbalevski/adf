/**
 * The owner's model options and settings, written as the engine's preset file
 * (`--models-preset`). Nothing about a model goes on the command line: there it
 * would override every preset.
 */
import { ADVANCED_OPTIONS } from '../../shared/local-models/advanced-options'
import { cacheRamMib } from '../../shared/local-models/fit'
import { draftsTokens } from '../../shared/local-models/speculative'
import type { KvCacheType, LocalModelOptions, SidecarKind } from '../../shared/types/local-models.types'
import { LocalModelsError } from './contract'

/** Options that have a setting of their own, with its name. Aliases too: the owner may have copied a command line. */
const MANAGED: Readonly<Record<string, string>> = {
  'ctx-size': 'Context', 'c': 'Context', 'parallel': 'Parallel', 'np': 'Parallel',
  'cache-type-k': 'KV cache', 'cache-type-v': 'KV cache', 'ctk': 'KV cache', 'ctv': 'KV cache',
  'n-gpu-layers': 'GPU layers', 'gpu-layers': 'GPU layers', 'ngl': 'GPU layers', 'device': 'Device', 'dev': 'Device',
  'mmproj-auto': 'Vision', 'no-mmproj': 'Vision', 'sleep-idle-seconds': 'Idle', 'models-max': 'Loaded models', 'port': 'Port',
}

const KV_CACHE: readonly KvCacheType[] = ['f16', 'q8_0', 'q4_0']

function refuse(message: string): never {
  throw new LocalModelsError('bad_option', message)
}

/**
 * The engine's preset reader ends a value at the first `;` or `#` and a line at
 * a line break; there is no way to quote them. Brackets open a section.
 */
function assertOneValue(key: string, value: string): void {
  if (value === '' || value !== value.trim() || /[;#[\]\u0000-\u001f\u007f\u2028\u2029]/.test(value)) {
    refuse(`The value of ${key} is empty or has a character that cannot be used (; # [ ] or a line break).`)
  }
}

/** Checks options from outside and drops the absent ones. Throws `bad_option` with a sentence for the owner. */
export function checkModelOptions(input: unknown): LocalModelOptions {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) refuse('Options must be an object.')
  const options: LocalModelOptions = {}
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue
    switch (key) {
      case 'context':
        if (!Number.isInteger(value) || value < 512 || value > 16_777_216) refuse('Context must be a whole number from 512 to 16777216.')
        options.context = value
        break
      case 'gpuLayers':
        if (!Number.isInteger(value) || value < 0 || value > 1000) refuse('GPU layers must be a whole number from 0 to 1000.')
        options.gpuLayers = value
        break
      case 'kvCache':
        if (!KV_CACHE.includes(value)) refuse(`KV cache must be one of ${KV_CACHE.join(', ')}.`)
        options.kvCache = value
        break
      case 'speculative': case 'vision': case 'keepLoaded':
        if (typeof value !== 'boolean') refuse(`${key} must be true or false.`)
        options[key] = value
        break
      case 'advanced':
        options.advanced = checkAdvanced(value)
        if (options.advanced.length === 0) delete options.advanced
        break
      default:
        refuse(`There is no model option named ${JSON.stringify(key).slice(0, 60)}.`)
    }
  }
  return options
}

/** Reads stored options: one that cannot be used is left out and named in `problems`, and the others stay. */
export function readModelOptions(stored: unknown): { options: LocalModelOptions; problems: string[] } {
  const problems: string[] = []
  const usable = <T>(check: () => T): T | undefined => {
    try {
      return check()
    } catch (err) {
      problems.push((err as Error).message)
      return undefined
    }
  }
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) {
    usable(() => checkModelOptions(stored))
    return { options: {}, problems }
  }
  const options: LocalModelOptions = {}
  for (const [key, value] of Object.entries(stored)) {
    if (key !== 'advanced' || !Array.isArray(value)) {
      Object.assign(options, usable(() => checkModelOptions({ [key]: value })))
      continue
    }
    let advanced: NonNullable<LocalModelOptions['advanced']> = []
    for (const entry of value) advanced = usable(() => checkAdvanced([...advanced, entry])) ?? advanced
    if (advanced.length > 0) options.advanced = advanced
  }
  return { options, problems }
}

function checkAdvanced(input: unknown): { key: string; value: string }[] {
  if (!Array.isArray(input)) refuse('Advanced options must be a list.')
  const seen = new Set<string>()
  return input.map((entry: unknown) => {
    const { key: rawKey, value: rawValue } = (entry ?? {}) as { key?: unknown; value?: unknown }
    if (typeof rawKey !== 'string' || !['string', 'number', 'boolean'].includes(typeof rawValue)) refuse('An advanced option needs a name and a value.')
    const key = rawKey.trim().replace(/^-+/, '')
    const value = String(rawValue).trim()
    if (Object.hasOwn(MANAGED, key)) refuse(`${key} is set by ADF. Use the ${MANAGED[key]} setting.`)
    if (!Object.hasOwn(ADVANCED_OPTIONS, key)) refuse(`${JSON.stringify(key).slice(0, 60)} is not an option ADF accepts. Use the long name of a llama-server option about memory, sampling, chat or speculative decoding.`)
    if (seen.has(key)) refuse(`${key} is given more than once.`)
    seen.add(key)
    assertOneValue(key, value)
    if (!ADVANCED_OPTIONS[key](value)) refuse(`${JSON.stringify(value).slice(0, 60)} is not a value ${key} accepts.`)
    return { key, value }
  })
}

export interface PresetModel {
  id: string
  options: LocalModelOptions
  /** Tokens each request can use, already decided. */
  context: number
  /** Folder models: the files. A downloaded model is found by its id. */
  files?: { model: string; mmproj?: string }
  draft?: { kind: SidecarKind; path?: string }
  /** The model's own file has an MTP draft head. */
  draftHead?: boolean
}

export interface PresetSettings {
  parallel: number
  idleMinutes: number
  /** What the prompt cache is a part of: the owner's limit, else the RAM. */
  ramBytes: number
  /** The engine's `device` value; undefined = its own choice. */
  device?: string
}

type Section = Map<string, string>

function render(name: string, section: Section): string {
  return `[${name}]\n${[...section].map(([key, value]) => `${key} = ${value}\n`).join('')}`
}

export interface Preset {
  text: string
  /** The part all models share. */
  head: string
  /** Each model's part with the shared one: a model whose text changes is loaded again. */
  sections: Map<string, string>
}

export function speculativeActive({ options, draft, draftHead = false }: Pick<PresetModel, 'options' | 'draft' | 'draftHead'>): boolean {
  return draftsTokens(options, { file: draft !== undefined, builtIn: draftHead })
}

export function buildPreset(settings: PresetSettings, models: PresetModel[]): Preset {
  const shared: Section = new Map([
    // Models load from disk only; a download has its own process.
    ['offline', 'true'],
    ['parallel', String(settings.parallel)],
    ['cache-ram', String(cacheRamMib(settings.ramBytes))],
  ])
  if (settings.device !== undefined) shared.set('device', settings.device)
  const head = render('*', shared)
  const sections = new Map<string, string>()
  for (const model of models) {
    const { options } = model
    const section: Section = new Map()
    if (model.files) section.set('model', model.files.model)
    // The engine divides its context between the requests that run at the same time.
    section.set('ctx-size', String(model.context * settings.parallel))
    const kvCache = options.kvCache ?? 'f16'
    if (kvCache !== 'f16') section.set('cache-type-k', kvCache).set('cache-type-v', kvCache)
    if (options.gpuLayers !== undefined) section.set('n-gpu-layers', String(options.gpuLayers))
    if (options.vision === false) section.set('mmproj-auto', 'false')
    else if (model.files?.mmproj) section.set('mmproj', model.files.mmproj)
    const idle = options.keepLoaded || settings.idleMinutes === 0 ? -1 : Math.round(settings.idleMinutes * 60)
    section.set('sleep-idle-seconds', String(idle))
    const drafts = speculativeActive(model)
    if (drafts && model.draft?.path) section.set('spec-draft-model', model.draft.path)
    if (drafts) section.set('spec-type', `draft-${model.draft?.kind ?? 'mtp'}`)
    for (const { key, value } of options.advanced ?? []) {
      if (key !== 'spec-type' || (!drafts && options.speculative !== false)) {
        section.set(key, value)
        continue
      }
      // The Speculative setting decides about the draft head; the other types stay.
      const types = [section.get(key), ...value.split(',').filter((type) => type !== 'draft-mtp')].filter((type) => type !== undefined)
      if (types.length > 0) section.set(key, types.join(','))
    }
    sections.set(model.id, render(model.id, section))
  }
  for (const [id, section] of sections) sections.set(id, head + section)
  return presetOf(head, sections)
}

function presetOf(head: string, sections: Map<string, string>): Preset {
  const parts = [...sections.values()].map((section) => section.slice(head.length))
  return { text: ['; Written by ADF. Changes made here are lost.\nversion = 1\n', head, ...parts].join('\n'), head, sections }
}

/** The same preset without the part of `id`; the other models stay as they are. */
export function withoutModel({ head, sections }: Preset, id: string): Preset {
  return presetOf(head, new Map([...sections].filter(([other]) => other !== id)))
}
