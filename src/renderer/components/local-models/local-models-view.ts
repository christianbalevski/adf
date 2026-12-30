import { estimateFit, automaticContext, cacheRamOf, type FitInput } from '../../../shared/local-models/fit'
import { memoryForModels } from '../../../shared/local-models/memory'
import { draftsTokens, type DraftHeads } from '../../../shared/local-models/speculative'
import type {
  CatalogEntry, CatalogFile, EngineInfo, FitVerdict, GgufFacts, KvCacheType, LocalHardware, LocalModel, LocalModelOptions, LocalModelsState, ModelFit, SidecarKind, TransferProgress,
} from '../../../shared/types/local-models.types'

/** The words and numbers of the Local models page. Pure. */

/** A file size, in the decimal units Hugging Face and the Finder use. */
export function formatSize(bytes: number): string {
  if (bytes < 1e6) return `${Math.max(0, Math.round(bytes / 1e3))} KB`
  if (bytes < 1e9) return `${Math.round(bytes / 1e6)} MB`
  const gb = bytes / 1e9
  return `${gb >= 100 ? Math.round(gb) : gb.toFixed(1)} GB`
}

/** Memory, in the binary units it is sold in: a 64 GB machine reads 64 GB. */
export function formatMemory(bytes: number): string {
  const gb = bytes / 2 ** 30
  if (gb < 1) return `${Math.round(bytes / 2 ** 20)} MB`
  const text = gb >= 100 ? String(Math.round(gb)) : gb.toFixed(1).replace(/\.0$/, '')
  return `${text} GB`
}

/** Tokens: 32768 is 32K, 1048576 is 1M. */
export function formatContext(tokens: number): string {
  if (tokens >= 2 ** 20 && tokens % 2 ** 20 === 0) return `${tokens / 2 ** 20}M`
  if (tokens >= 1024) return `${Math.round(tokens / 1024)}K`
  return String(tokens)
}

/** Parameters: 8.2B, 270M. */
export function formatParameters(count: number): string {
  if (count >= 1e9) return `${(count / 1e9).toFixed(count >= 1e10 ? 0 : 1).replace(/\.0$/, '')}B`
  return `${Math.round(count / 1e6)}M`
}

export function formatCount(count: number): string {
  if (count >= 1e6) return `${(count / 1e6).toFixed(1).replace(/\.0$/, '')}M`
  if (count >= 1e3) return `${Math.round(count / 1e3)}K`
  return String(count)
}

export function formatSpeed(tokensPerSecond: number): string {
  return `${tokensPerSecond >= 10 ? Math.round(tokensPerSecond) : tokensPerSecond.toFixed(1)} tok/s`
}

function formatLeft(seconds: number): string {
  if (seconds < 60) return 'under a minute left'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min left`
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min left`
}

export function progressShare(progress: TransferProgress | undefined): number {
  return progress && progress.totalBytes > 0 ? Math.min(1, progress.doneBytes / progress.totalBytes) : 0
}

/** `1.2 GB of 5.1 GB · 45 MB/s · 2 min left` */
export function progressText(progress: TransferProgress): string {
  const parts = [progress.totalBytes > 0 ? `${formatSize(progress.doneBytes)} of ${formatSize(progress.totalBytes)}` : formatSize(progress.doneBytes)]
  if (progress.bytesPerSecond) {
    parts.push(`${formatSize(progress.bytesPerSecond)}/s`)
    if (progress.totalBytes > progress.doneBytes) parts.push(formatLeft((progress.totalBytes - progress.doneBytes) / progress.bytesPerSecond))
  }
  return parts.join(' · ')
}

// ---- Machine and engine -------------------------------------------------------

const BACKEND_NAMES: Record<LocalHardware['backend'], string> = { metal: 'Metal', vulkan: 'Vulkan', cpu: 'CPU' }

/** `Apple M3 Max · 64 GB` */
export function machineText(hardware: LocalHardware): string {
  return [hardware.cpu || `${hardware.platform} ${hardware.arch}`, `${formatMemory(hardware.ramBytes)} memory`].join(' · ')
}

/** What the engine runs on: `GPU (Metal), up to 48 GB for models`. */
export function runsOnText(hardware: LocalHardware): string {
  const most = `up to ${formatMemory(hardware.usableBytes)} for models`
  if (hardware.backend === 'cpu') return `CPU, ${most}`
  const gpu = hardware.unifiedMemory ? undefined : hardware.gpus.find((g) => !g.integrated)?.name ?? hardware.gpus[0]?.name
  return `${gpu ?? 'GPU'} (${BACKEND_NAMES[hardware.backend]}), ${most}`
}

export type Tone = 'ok' | 'busy' | 'down' | 'off'

export function engineStatus(engine: EngineInfo, enabled: boolean): { tone: Tone; label: string } {
  if (!enabled) return { tone: 'off', label: 'Off' }
  switch (engine.status) {
    case 'unsupported': return { tone: 'down', label: 'Not supported' }
    case 'not-installed': return { tone: 'off', label: 'Not installed' }
    case 'installing': return { tone: 'busy', label: 'Installing' }
    case 'stopped': return { tone: 'off', label: 'Stopped' }
    case 'starting': return { tone: 'busy', label: 'Starting' }
    case 'running': return { tone: 'ok', label: 'Running' }
    case 'failed': return { tone: 'down', label: 'Failed' }
  }
}

// ---- Models -------------------------------------------------------------------

/** Downloaded in full, or read from a folder: agents can use it. */
export function isInstalled(model: LocalModel): boolean {
  return model.status !== 'downloading' && model.status !== 'paused'
}

export function installedModels(state: LocalModelsState | null): LocalModel[] {
  return state ? state.models.filter(isInstalled) : []
}

/** The model agents without their own get: the chosen one while it is installed, else the first installed (the daemon's rule, syncLocalDefaultModel). */
export function localDefaultModel(chosen: string | undefined, state: LocalModelsState | null): string | undefined {
  const installed = installedModels(state)
  return (installed.find((m) => m.id === chosen) ?? installed[0])?.id
}

export function modelStatus(model: LocalModel): { tone: Tone; label: string } {
  switch (model.status) {
    case 'downloading': return { tone: 'busy', label: 'Downloading' }
    case 'paused': return { tone: 'off', label: 'Paused' }
    case 'unloaded': return { tone: 'off', label: 'Not loaded' }
    case 'loading': return { tone: 'busy', label: model.loadProgress ? `Loading ${Math.round(model.loadProgress * 100)}%` : 'Loading' }
    case 'loaded': return { tone: 'ok', label: 'Loaded' }
    case 'failed': return { tone: 'down', label: 'Failed' }
  }
}

/** Vision, tool and reasoning marks, in this order. */
export function marks(facts: GgufFacts | undefined, vision: boolean): string[] {
  return [vision && 'Vision', facts?.tools && 'Tools', facts?.reasoning && 'Reasoning'].filter((mark): mark is string => !!mark)
}

/** `Q4_K_M · 5.1 GB · 32K context` */
export function modelFacts(model: LocalModel): string[] {
  return [
    model.facts?.parameterCount ? formatParameters(model.facts.parameterCount) : null,
    model.quant,
    model.sizeBytes ? formatSize(model.sizeBytes) : null,
    model.context ? `${formatContext(model.context)} context` : null,
  ].filter((part): part is string => !!part)
}

/** The model's chat template has no tool calls. Undefined is not known, and says nothing. */
export const NO_TOOLS_NOTE = 'No tool calling. Agents cannot use tools with this model.'

export const FIT_LABELS: Record<FitVerdict, string> = { fits: 'Fits', slow: 'Slow', 'too-large': 'Too large', unknown: 'Unknown' }

/** What a verdict means on this machine. */
export function fitTip(fit: ModelFit, hardware: LocalHardware): string {
  const needs = `Needs about ${formatMemory(fit.bytes)} at ${formatContext(fit.context)} context.`
  const have = formatMemory(memoryForModels(hardware))
  switch (fit.verdict) {
    case 'fits': return `${needs} ${have} is available for models.`
    case 'slow': return hardware.backend === 'cpu' ? `${needs} It runs on the CPU.` : `${needs} ${formatMemory(hardware.usableBytes)} is available on the GPU, so part of it runs on the CPU.`
    case 'too-large': return `${needs} ${have} is available for models.`
    case 'unknown': return 'The file has no size data.'
  }
}

/** The id to download with one press: the entry's own choice, else its recommended file. */
export function downloadChoice(entry: CatalogEntry, files?: CatalogFile[]): string | undefined {
  return entry.recommendedModel ?? files?.find((f) => f.recommended)?.model
}

/** `https://huggingface.co/owner/repo/…` pasted in the search field is the repository. */
export function searchText(raw: string): string {
  const text = raw.trim()
  const link = /^(?:https?:\/\/)?(?:www\.)?(?:huggingface\.co|hf\.co)\/([^/\s?#]+\/[^/\s?#]+)/i.exec(text)
  return link ? link[1] : text
}

/** The last part of a model id: what a narrow control shows. */
/** `owner/Name-GGUF:Q8_0` → `Name`; a file's path → its name. For places without the state. */
export function localModelLabel(id: string): string {
  return (id.split('/').pop() ?? id).replace(/\.gguf$/i, '').replace(/-GGUF(?=:|$)/i, '').replace(/:[^:]*$/, '')
}

export function shortModelName(id: string, state: LocalModelsState | null): string {
  return state?.models.find((m) => m.id === id)?.name ?? localModelLabel(id)
}

// ---- Options ------------------------------------------------------------------

export const DRAFT_NAMES: Record<Exclude<SidecarKind, 'mmproj'>, string> = { mtp: 'MTP', dflash: 'DFlash', eagle3: 'EAGLE-3', dspark: 'DSpark' }
export const KV_CACHE_NAMES: Record<KvCacheType, string> = { f16: 'F16', q8_0: 'Q8', q4_0: 'Q4' }
/** The engine's own precision when none is set. */
export const AUTOMATIC_KV_CACHE: KvCacheType = 'f16'

const SMALLEST_CONTEXT = 4096

/** Doubling steps from 4K up to the trained length, which is always the last one; `extra` (a value set another way) is kept in order. */
export function contextSteps(trained: number | undefined, extra?: number): number[] {
  const most = trained && trained > 0 ? trained : 131_072
  const steps: number[] = []
  for (let step = SMALLEST_CONTEXT; step < most; step *= 2) steps.push(step)
  steps.push(most)
  if (extra && !steps.includes(extra)) steps.push(extra)
  return steps.sort((a, b) => a - b)
}

export function draftHeads(model: LocalModel): DraftHeads {
  return { file: !!model.draft && model.draft !== 'mmproj', builtIn: model.facts?.draftHead === true }
}

function draftsBuiltIn(model: LocalModel, options: LocalModelOptions): boolean {
  const heads = draftHeads(model)
  return !heads.file && draftsTokens(options, heads)
}

/** The memory of `model` with `options` on this machine; null without the file's facts. */
export function optionsFit(model: LocalModel, options: LocalModelOptions, state: LocalModelsState): ModelFit | null {
  if (!model.facts || !model.sizeBytes) return null
  const base = {
    facts: model.facts,
    sizeBytes: model.sizeBytes,
    builtInDraft: draftsBuiltIn(model, options),
    kvCache: options.kvCache ?? AUTOMATIC_KV_CACHE,
    parallel: state.settings.parallel,
    cacheRamMib: cacheRamOf(options.advanced),
    hardware: state.hardware,
  }
  const off = (!model.vision || options.vision === false) && (!model.draft || options.speculative === false)
  const input = { ...base, sidecarBytes: off ? 0 : sidecarBytes(model, base) }
  return estimateFit({ ...input, context: options.context ?? automaticContext(input) })
}

/** The size of the projector and draft head: what the server's own estimate, for the saved options, has over the model alone. */
function sidecarBytes(model: LocalModel, base: Omit<FitInput, 'context'>): number {
  if (!model.fit || model.fit.bytes <= 0) return 0
  const saved = { ...base, builtInDraft: draftsBuiltIn(model, model.options), kvCache: model.options.kvCache ?? AUTOMATIC_KV_CACHE, cacheRamMib: cacheRamOf(model.options.advanced), context: model.fit.context }
  const smallest = estimateFit({ ...saved, sidecarBytes: 1 }).bytes
  return Math.max(0, model.fit.bytes - smallest)
}

/** An option left out is automatic: undefined values go, and so does an empty Advanced list. */
export function cleanOptions(options: LocalModelOptions): LocalModelOptions {
  const next: LocalModelOptions = { ...options }
  if (next.advanced?.length === 0) delete next.advanced
  for (const key of Object.keys(next) as (keyof LocalModelOptions)[]) if (next[key] === undefined) delete next[key]
  return next
}

/** `After 30 minutes` / `Never` for the idle setting. */
export function idleText(minutes: number): string {
  if (minutes === 0) return 'Never'
  if (minutes % 60 === 0) return minutes === 60 ? '1 hour' : `${minutes / 60} hours`
  return minutes === 1 ? '1 minute' : `${minutes} minutes`
}

/** The line of the built-in provider in Settings → Providers: how many models, and the one agents start on. */
export function localProviderDetail(state: LocalModelsState | null, chosen: string | undefined): string {
  if (!state) return 'Models that run on the server.'
  if (!state.settings.enabled) return 'Off'
  const count = installedModels(state).length
  if (count === 0) return 'No models yet'
  const model = localDefaultModel(chosen, state)
  return `${count} ${count === 1 ? 'model' : 'models'}${model ? ` · ${shortModelName(model, state)}` : ''}`
}

export function foundFolderText(found: { app: string; models: number }): string {
  return `${found.app}, ${found.models} ${found.models === 1 ? 'model' : 'models'}`
}
