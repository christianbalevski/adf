/** Reads and checks LocalModelsSettings: the stored value can come from an older version or from an editor. */
import { isAbsolute, resolve } from 'node:path'
import {
  DEFAULT_LOCAL_MODELS_SETTINGS, type LocalModelOptions, type LocalModelsArgs, type LocalModelsSettings,
} from '../../shared/types/local-models.types'
import { LocalModelsError } from './contract'
import { readModelOptions } from './model-options'

function whole(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

const LIMITS = { parallel: [1, 64], maxLoaded: [1, 64], idleMinutes: [0, 525_600], memoryLimitGb: [0, 65_536], port: [1, 65_535] } as const
const LABELS = { parallel: 'Parallel', maxLoaded: 'Loaded models', idleMinutes: 'Idle', memoryLimitGb: 'Memory limit', port: 'Port' } as const
const DEVICES = ['auto', 'gpu', 'cpu'] as const

function storedModels(raw: Record<string, unknown>): [string, unknown][] {
  return Object.entries(typeof raw.models === 'object' && raw.models !== null ? raw.models : {})
}

/** The stored model options that readSettings leaves out: a sentence for each model with one. */
export function unusableOptions(stored: unknown): Map<string, string> {
  const raw = (typeof stored === 'object' && stored !== null ? stored : {}) as Record<string, unknown>
  return new Map(storedModels(raw).flatMap(([id, options]) => {
    const { problems } = readModelOptions(options)
    return problems.length > 0 ? [[id, `A stored option is ignored. ${problems.join(' ')}`] as const] : []
  }))
}

/** The stored settings with a default for every missing or unusable field. */
export function readSettings(stored: unknown): LocalModelsSettings {
  const raw = (typeof stored === 'object' && stored !== null ? stored : {}) as Record<string, unknown>
  const defaults = DEFAULT_LOCAL_MODELS_SETTINGS
  const number = (key: keyof typeof LIMITS): number => {
    const value = raw[key]
    return whole(value, LIMITS[key][0], LIMITS[key][1]) ? value : defaults[key]
  }
  const models: Record<string, LocalModelOptions> = {}
  for (const [id, options] of storedModels(raw)) models[id] = readModelOptions(options).options
  return {
    enabled: raw.enabled !== false,
    ...(typeof raw.modelsDir === 'string' && isAbsolute(raw.modelsDir) && { modelsDir: raw.modelsDir }),
    folders: Array.isArray(raw.folders) ? raw.folders.filter((f): f is string => typeof f === 'string' && isAbsolute(f)) : [],
    device: DEVICES.find((d) => d === raw.device) ?? defaults.device,
    parallel: number('parallel'),
    maxLoaded: number('maxLoaded'),
    idleMinutes: number('idleMinutes'),
    memoryLimitGb: number('memoryLimitGb'),
    port: number('port'),
    models,
  }
}

/** Applies the owner's change. Throws `bad_request` with the field's name. */
export function changeSettings(settings: LocalModelsSettings, change: LocalModelsArgs<'settings.update'>): LocalModelsSettings {
  const refuse = (message: string): never => { throw new LocalModelsError('bad_request', message) }
  const next = { ...settings }
  for (const [key, value] of Object.entries(change) as [string, unknown][]) {
    switch (key) {
      case 'enabled':
        if (typeof value !== 'boolean') refuse('enabled must be true or false.')
        next.enabled = value as boolean
        break
      case 'modelsDir':
        // An empty folder is the default one again.
        if (value === undefined || value === null || value === '') delete next.modelsDir
        else if (typeof value === 'string' && isAbsolute(value)) next.modelsDir = resolve(value)
        else refuse('The models folder must be an absolute path.')
        break
      case 'folders': {
        if (!Array.isArray(value) || !value.every((f) => typeof f === 'string' && isAbsolute(f))) refuse('Every folder must be an absolute path.')
        next.folders = [...new Set((value as string[]).map((f) => resolve(f)))]
        break
      }
      case 'device':
        if (!DEVICES.some((d) => d === value)) refuse(`Device must be one of ${DEVICES.join(', ')}.`)
        next.device = value as LocalModelsSettings['device']
        break
      case 'parallel': case 'maxLoaded': case 'idleMinutes': case 'memoryLimitGb': case 'port': {
        const [min, max] = LIMITS[key]
        if (!whole(value, min, max)) refuse(`${LABELS[key]} must be a whole number from ${min} to ${max}.`)
        next[key] = value as number
        break
      }
      default:
        refuse(`There is no setting named ${JSON.stringify(key).slice(0, 60)}.`)
    }
  }
  return next
}
