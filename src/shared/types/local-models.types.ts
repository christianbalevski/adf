/**
 * Local models: the daemon runs llama.cpp's `llama-server` in router mode and
 * offers it to agents as one built-in `openai-compatible` provider. These are
 * the types the daemon, Studio, the CLI and the terminal app share. Nothing
 * here is part of the ADF file format: an agent file carries only the provider
 * entry and a model id.
 */

/** The built-in provider's id in the daemon settings and in agent files. */
export const LOCAL_PROVIDER_ID = 'local'
/** Its provider catalog key (`ProviderConfig.preset`). */
export const LOCAL_PROVIDER_PRESET = 'local-models'
export const LOCAL_PROVIDER_NAME = 'Local models'
export const LOCAL_SERVER_DEFAULT_PORT = 11535
/**
 * The address a file carries for this provider. It is the same on every
 * machine. The daemon sends requests for it to its own engine, on the port the
 * engine really uses, with the engine's key.
 */
export const LOCAL_PROVIDER_BASE_URL = `http://127.0.0.1:${LOCAL_SERVER_DEFAULT_PORT}/v1`

/** The daemon settings key that holds LocalModelsSettings. */
export const LOCAL_MODELS_SETTINGS_KEY = 'localModels'

// ---- Settings ---------------------------------------------------------------

export type LocalDeviceMode = 'auto' | 'gpu' | 'cpu'
export type KvCacheType = 'f16' | 'q8_0' | 'q4_0'

/** Options of one model. An absent field is automatic. */
export interface LocalModelOptions {
  /** Tokens each request can use. The engine gets this times `parallel`. */
  context?: number
  /** KV cache precision, for K and V. */
  kvCache?: KvCacheType
  /** Speculative decoding. Automatic: on with a draft head in its own file, off with one inside the model's file. */
  speculative?: boolean
  /** Layers on the GPU. Automatic: the engine decides from free memory. */
  gpuLayers?: number
  /** Load the vision projector when the model has one. Automatic: on. */
  vision?: boolean
  /** Keep the model loaded: the idle time does not unload it. */
  keepLoaded?: boolean
  /** Any other llama-server option, by its long name without dashes. Blocked names are refused. */
  advanced?: { key: string; value: string }[]
}

export interface LocalModelsSettings {
  /** Off: the engine does not start and the provider offers no models. */
  enabled: boolean
  /** Where downloaded models are stored. Absent: `<user data>/local-models/models`. */
  modelsDir?: string
  /** More folders to read GGUF files from (LM Studio's models folder, for example). Never written to. */
  folders: string[]
  device: LocalDeviceMode
  /** Requests a model runs at the same time. */
  parallel: number
  /** Models in memory at the same time. */
  maxLoaded: number
  /** Minutes without a request before a model leaves memory; 0 = never. */
  idleMinutes: number
  /** GiB that all loaded models can take together, with their context and prompt cache; 0 = automatic. */
  memoryLimitGb: number
  /** Port of the engine's server. When it is in use, the engine takes a free one. */
  port: number
  models: Record<string, LocalModelOptions>
}

export const DEFAULT_LOCAL_MODELS_SETTINGS: LocalModelsSettings = {
  enabled: true,
  folders: [],
  device: 'auto',
  parallel: 1,
  maxLoaded: 1,
  idleMinutes: 30,
  memoryLimitGb: 0,
  port: LOCAL_SERVER_DEFAULT_PORT,
  models: {},
}

// ---- Hardware and fit -------------------------------------------------------

export interface LocalGpu {
  /** The engine's device name, e.g. `MTL0`, `Vulkan0`. */
  device: string
  name: string
  totalBytes: number
  freeBytes: number
  /** Shares system memory and is not used in automatic mode. Never true for Apple silicon. */
  integrated: boolean
}

export interface LocalHardware {
  platform: string
  arch: string
  cpu: string
  cores: number
  ramBytes: number
  /** GPU and CPU share one memory (Apple silicon). */
  unifiedMemory: boolean
  gpus: LocalGpu[]
  /** What the engine runs on with the current settings. */
  backend: 'metal' | 'vulkan' | 'cpu'
  /** Memory a model can use on the fast device: the GPU's, or RAM less a reserve on CPU; never more than the owner's limit. */
  usableBytes: number
  /** The owner's limit for all loaded models together. */
  limitBytes?: number
  /** The most a limit can be on this machine. */
  maxBytes: number
}

export interface SystemMemory {
  /** By all programs. */
  usedBytes: number
  totalBytes: number
  /** The machine is short of memory. */
  high: boolean
}

/** `fits`: runs on the fast device. `slow`: runs, partly or fully on the CPU. `too-large`: not enough memory. `unknown`: no size data. */
export type FitVerdict = 'fits' | 'slow' | 'too-large' | 'unknown'

export interface ModelFit {
  verdict: FitVerdict
  /** Estimated memory at `context` tokens. */
  bytes: number
  context: number
}

/** The GGUF header facts the estimate uses. */
export interface GgufFacts {
  architecture?: string
  contextLength?: number
  blockCount?: number
  embeddingLength?: number
  headCount?: number
  headCountKv?: number
  keyLength?: number
  valueLength?: number
  slidingWindow?: number
  expertCount?: number
  parameterCount?: number
  /** The chat template handles tool calls. */
  tools?: boolean
  /** The chat template or metadata shows a reasoning mode. */
  reasoning?: boolean
  /** The file has an MTP draft head of its own. Known once the file is on disk. */
  draftHead?: boolean
}

// ---- Engine and models ------------------------------------------------------

export type EngineStatus =
  | 'unsupported'
  | 'not-installed'
  | 'installing'
  | 'stopped'
  | 'starting'
  | 'running'
  | 'failed'

export interface EngineInfo {
  status: EngineStatus
  /** Installed llama.cpp build, e.g. `b13663`. */
  version?: string
  /** The build this ADF release is tested with. */
  pinnedVersion: string
  /** Another build is ready to install: the pinned one, or a newer one a check found. */
  update?: { version: string; tested: boolean; downloadBytes: number }
  /** Size of the first install. */
  downloadBytes?: number
  progress?: TransferProgress
  /** The server's address when it runs, e.g. `http://127.0.0.1:11535/v1`. */
  url?: string
  /** The configured port was in use. */
  portTaken?: boolean
  /** Changed settings wait for the current request to end. */
  pending?: boolean
  error?: string
}

export interface TransferProgress {
  doneBytes: number
  totalBytes: number
  bytesPerSecond?: number
}

export type SidecarKind = 'mmproj' | 'mtp' | 'dflash' | 'eagle3' | 'dspark'

export type LocalModelStatus =
  | 'downloading'
  /** A download that stopped; it can continue. */
  | 'paused'
  | 'unloaded'
  | 'loading'
  | 'loaded'
  | 'failed'

export interface LocalModel {
  /** The model id agents use: `<owner>/<repo>:<quant>` for a download, `<path under the folder>` for a folder model. Case-sensitive. */
  id: string
  /** Short display name. */
  name: string
  source: 'download' | 'folder'
  /** The model's file on the daemon's machine, the first one of a split model. */
  path?: string
  /** Hugging Face repository, when known. */
  repo?: string
  quant?: string
  status: LocalModelStatus
  error?: string
  progress?: TransferProgress
  /** 0–1 while `loading`. */
  loadProgress?: number
  /** 0–1 while the model reads the prompt of a request, without the part it kept from the last one. */
  promptProgress?: number
  sizeBytes?: number
  facts?: GgufFacts
  vision: boolean
  /** A draft head is on disk, in its own file. */
  draft?: SidecarKind
  fit?: ModelFit
  /** While in memory: what it takes, measured where the system tells, else estimated. */
  memoryBytes?: number
  /** A request waits until other models leave memory. */
  waitsForMemory?: boolean
  /** Tokens each request can use, as the engine reports it or as it will load. */
  context?: number
  options: LocalModelOptions
  /** From the last request or benchmark in this daemon run. */
  tokensPerSecond?: number
  /** This entry is in the tested list. */
  tested?: boolean
}

export interface LocalModelsState {
  settings: LocalModelsSettings
  engine: EngineInfo
  hardware: LocalHardware
  models: LocalModel[]
  modelsDir: string
  memory?: SystemMemory
  freeDiskBytes?: number
  /** Model folders of other apps found on this machine and not in `settings.folders`. */
  foundFolders: { path: string; app: string; models: number }[]
  /** A Hugging Face token is stored. */
  hasHfToken: boolean
}

// ---- Catalog ----------------------------------------------------------------

export type CatalogSort = 'trending' | 'downloads' | 'recent'

export interface CatalogEntry {
  repo: string
  name: string
  owner: string
  /** One short sentence; tested entries only. */
  description?: string
  tested: boolean
  /** Tested entries: the quant to download on this machine. */
  recommendedModel?: string
  facts: GgufFacts
  vision: boolean
  downloads?: number
  likes?: number
  updatedAt?: string
  /** Needs an accepted licence and a token. */
  gated: boolean
  /** Best fit over the repository's files; absent in search results until the detail is read. */
  fit?: ModelFit
  sizeBytes?: number
}

export interface CatalogPage {
  entries: CatalogEntry[]
  /** Pass back to get the next page. */
  cursor?: string
}

export interface CatalogFile {
  /** The id to download: `<owner>/<repo>:<quant>`. */
  model: string
  quant: string
  sizeBytes: number
  /** Shards of this quant. */
  files: number
  fit: ModelFit
  recommended: boolean
  installed: boolean
}

export interface CatalogDetail extends CatalogEntry {
  files: CatalogFile[]
  /** Sidecars the repository offers. */
  sidecars: SidecarKind[]
  licence?: string
  url: string
}

export interface BenchmarkResult {
  model: string
  /** Prompt tokens per second. */
  promptPerSecond: number
  /** Generated tokens per second. */
  tokensPerSecond: number
  /** Generated tokens per second without speculative decoding; only when the model has a draft head. */
  withoutSpeculative?: number
}

// ---- Operations ---------------------------------------------------------------

/**
 * Every operation, its arguments and its answer. Studio calls
 * `adfApi.localModels(op, args)`; the daemon client has the same method; each
 * op is one HTTP route (LOCAL_MODELS_ROUTES).
 */
export interface LocalModelsOps {
  'state': { args: undefined; result: LocalModelsState }
  'settings.update': { args: Partial<Omit<LocalModelsSettings, 'models'>>; result: LocalModelsState }
  'engine.install': { args: { version?: string }; result: LocalModelsState }
  'engine.check': { args: undefined; result: LocalModelsState }
  'engine.start': { args: undefined; result: LocalModelsState }
  'engine.stop': { args: undefined; result: LocalModelsState }
  'engine.log': { args: undefined; result: { lines: string[] } }
  /** The server's key, for other apps on this machine. Local callers only. */
  'engine.key': { args: undefined; result: { url: string; key: string } }
  'catalog.tested': { args: undefined; result: CatalogPage }
  'catalog.search': { args: { query?: string; sort?: CatalogSort; cursor?: string }; result: CatalogPage }
  'catalog.detail': { args: { repo: string }; result: CatalogDetail }
  /** Starts or continues a download. Installs the engine first when it is missing. */
  'model.download': { args: { model: string }; result: LocalModelsState }
  'model.pause': { args: { model: string }; result: LocalModelsState }
  /** Deletes a download, finished or not. Refused for folder models. */
  'model.delete': { args: { model: string }; result: LocalModelsState }
  'model.load': { args: { model: string }; result: LocalModelsState }
  'model.unload': { args: { model: string }; result: LocalModelsState }
  /** Replaces the model's options; `{}` is automatic. A loaded model reloads on its next request. */
  'model.options': { args: { model: string; options: LocalModelOptions }; result: LocalModelsState }
  'model.benchmark': { args: { model: string }; result: BenchmarkResult }
  /** An empty token removes the stored one. */
  'token.set': { args: { token: string }; result: LocalModelsState }
}

export type LocalModelsOp = keyof LocalModelsOps
export type LocalModelsArgs<Op extends LocalModelsOp> = LocalModelsOps[Op]['args']
export type LocalModelsResult<Op extends LocalModelsOp> = LocalModelsOps[Op]['result']

/** One call for every operation. */
export type LocalModelsCall = <Op extends LocalModelsOp>(
  op: Op,
  ...args: LocalModelsArgs<Op> extends undefined ? [] : [LocalModelsArgs<Op>]
) => Promise<LocalModelsResult<Op>>

/** Error codes the service throws (LocalModelsError.code) and the routes answer. */
export type LocalModelsErrorCode =
  | 'unsupported_platform'
  | 'disabled'
  | 'engine_not_installed'
  | 'engine_failed'
  | 'engine_busy'
  | 'model_not_found'
  | 'model_not_installed'
  | 'model_load_failed'
  | 'not_enough_disk'
  | 'gated'
  | 'network'
  | 'bad_option'
  | 'bad_request'
  | 'not_deletable'
  | 'secret_store_locked'
