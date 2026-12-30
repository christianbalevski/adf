/**
 * Local models: the engine, its models, and every operation on them.
 *
 * The files on disk say which models exist, so ADF lists them while the engine
 * is stopped. The running engine adds what is loaded or downloading. Changes to
 * the engine (start, stop, new options) go through one queue, `serial`.
 */
import { execFile, spawn as nodeSpawn } from 'node:child_process'
import { mkdir, stat, statfs } from 'node:fs/promises'
import { arch, cpus, homedir, platform, totalmem } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  LOCAL_MODELS_SETTINGS_KEY,
  type BenchmarkResult, type EngineInfo, type GgufFacts, type LocalGpu, type LocalHardware, type LocalModel, type LocalModelOptions,
  type LocalModelsArgs, type LocalModelsOp, type LocalModelsOps, type LocalModelsResult, type LocalModelsSettings, type LocalModelsState,
  type SidecarKind, type SystemMemory, type TransferProgress,
} from '../../shared/types/local-models.types'
import { automaticContext, cacheRamOf, estimateFit } from '../../shared/local-models/fit'
import { draftsTokens } from '../../shared/local-models/speculative'
import { replaceFileStrictAsync } from '../utils/atomic-json'
import { canonicalModelId, DRAFT_KINDS, readUnfinishedDownloads, scanCachedModels, type CachedModel, type UnfinishedDownload } from './cached-models'
import { createCatalog, type Catalog, type CatalogContext } from './catalog'
import { TESTED_MODELS } from './catalog/tested-models'
import { LocalModelsError, type LocalModelsService } from './contract'
import { deleteCachedModel } from './delete-cached'
import {
  engineExecutable, findNewestEngine, installEngine, readCurrentEngine, reason, recordLoaded, removeOtherEngines, removeUnfinishedInstalls, revertEngine,
  type CurrentEngine, type RunCommand,
} from './engine-install'
import { engineBuild, PINNED_ENGINE_VERSION, pinnedEngineAsset, type EngineAsset } from './engine-manifest'
import { engineEnv, EngineProcess, loadEngineKey, pidFilePath, type EngineLaunch, type EngineProcessDeps } from './engine-process'
import { findModelFolders, scanFolders, type FolderModel } from './folders'
import { describeHardware, deviceOption, isAppleSilicon, listDevices, type SystemInfo } from './hardware'
import { buildPreset, checkModelOptions, speculativeActive, withoutModel, type Preset } from './model-options'
import { downloadBytes, loadFraction, RouterClient, RouterError, type RouterEvent, type RouterModel } from './router-client'
import { changeSettings, readSettings, unusableOptions } from './settings'
import { readModelProcesses, readSystemMemory } from './system-memory'

const DISK_TTL_MS = 5_000
const ROUTER_TTL_MS = 900
const FOUND_FOLDERS_TTL_MS = 60_000
const DEVICES_RETRY_MS = 60_000
/** Kept free next to a download. */
const DISK_RESERVE = 1024 ** 3
/** A request that was just given the engine's address may not have reached it yet. */
const HANDOVER_MS = 1_500
const GIB = 1024 ** 3
const MEMORY_TTL_MS = 5_000
/** Between two looks whether there is memory for a model. */
const WAIT_MS = 500
const TESTED_REPOS = new Set(TESTED_MODELS.map((model) => model.repo))
const BENCHMARK_TOKENS = 256
const BENCHMARK_PROMPT = 'Local models run on the same computer as the agent that uses them. '.repeat(24) + '\n\nWrite a long, detailed explanation of how a computer keeps a program and its data in memory.\n'

export interface LocalModelsDeps {
  userDataDir: string
  settings: { get(key: string): unknown; set(key: string, value: unknown): void }
  /** The Hugging Face token. A method that throws means the store is locked. */
  token: {
    get(): string | undefined | null | Promise<string | undefined | null>
    set(token: string): void | Promise<void>
    delete(): void | Promise<void>
  }
  fetch?: typeof fetch
  spawn?: EngineProcessDeps['spawn']
  run?: RunCommand
  catalog?: Catalog
  system?: SystemInfo
  homeDir?: string
  freeDisk?: (folder: string) => Promise<number | undefined>
  /** The ids of the models that can run, in a stable order: after the first scan of the disk, and when they change. */
  onInstalled?: (ids: string[]) => void
}

interface Download {
  /** `waiting`: for the engine or for Hugging Face. `stopped`: ended with `error`; it can continue. */
  phase: 'waiting' | 'active' | 'stopped'
  progress?: TransferProgress
  error?: string
  /** The last speed measurement. */
  mark?: { at: number; bytes: number }
  /** The engine was asked and has not answered: it knows no download yet that it could stop. */
  starting?: boolean
}

interface Disk {
  cached: CachedModel[]
  unfinished: UnfinishedDownload[]
  folders: FolderModel[]
}

/** A model on disk that the engine can load. */
interface Installed {
  id: string
  path: string
  sizeBytes: number
  sidecarBytes: number
  vision: boolean
  draft?: SidecarKind
  cached?: CachedModel
  folder?: FolderModel
}

interface Plan {
  preset: Preset
  launch: EngineLaunch
  /** Everything of `launch` that needs a new process. */
  launchKey: string
}

const defaultRun: RunCommand = (file, args, opts = {}) => new Promise((resolve) => {
  execFile(file, args, {
    timeout: opts.timeoutMs, windowsHide: true, maxBuffer: 32 * 1024 * 1024, signal: opts.signal, env: opts.env ?? engineEnv(process.env),
  }, (err, stdout, stderr) => {
    const code = err ? (typeof err.code === 'number' ? err.code : null) : 0
    resolve({ code, stdout, stderr: stderr || (code === null ? err?.message ?? '' : '') })
  })
})

async function defaultFreeDisk(folder: string): Promise<number | undefined> {
  for (let dir = folder; ; dir = dirname(dir)) {
    try {
      const { bavail, bsize } = await statfs(dir)
      return bavail * bsize
    } catch {
      if (dirname(dir) === dir) return undefined
    }
  }
}

/** Downloads first, then folder models; each sorted by id. */
function installedOf({ cached, folders }: Disk): Installed[] {
  return [
    ...cached.map((model): Installed => ({
      id: model.id, path: model.path, sizeBytes: model.sizeBytes, sidecarBytes: model.sidecarBytes,
      vision: model.sidecars.includes('mmproj'), draft: DRAFT_KINDS.find((kind) => model.sidecars.includes(kind)), cached: model,
    })),
    ...folders.filter((model) => !model.error).map((model): Installed => ({
      id: model.id, path: model.path, sizeBytes: model.sizeBytes, sidecarBytes: model.sidecarBytes,
      vision: model.mmproj !== undefined, draft: model.draft?.kind, folder: model,
    })),
  ]
}

/** Free memory changes all the time: in small steps, most answers to clients stay the same. */
function inSteps(bytes: number): number {
  const step = GIB / 8
  return Math.round(bytes / step) * step
}

/** Memory; `gigabytes` is for files. */
function gibibytes(bytes: number): string {
  return `${(bytes / GIB).toFixed(1).replace(/\.0$/, '')} GB`
}

function isInMemory(model: RouterModel | undefined): boolean {
  return model?.status === 'loaded' || model?.status === 'loading'
}

function gigabytes(bytes: number): string {
  return `${(bytes / 1e9).toFixed(1)} GB`
}

export function createLocalModelsService(deps: LocalModelsDeps): LocalModelsService {
  return new Service(deps)
}

class Service implements LocalModelsService {
  private readonly folder: string
  private readonly engineRoot: string
  private readonly system: SystemInfo
  private readonly fetchImpl: typeof fetch
  private readonly run: RunCommand
  private readonly catalog: Catalog
  private readonly process: EngineProcess
  private readonly ready: Promise<void>
  private readonly closing = new AbortController()

  private current: CurrentEngine | null = null
  /** Undefined without an engine, and when it could not list them: `devicesError` says so then. */
  private gpus: LocalGpu[] | undefined
  private devicesError: string | undefined
  private devicesRead: { at: number; done: Promise<void> } | null = null
  private newest: EngineAsset | null = null
  private installing: { progress?: TransferProgress; done: Promise<void> } | null = null
  private starting = false
  private failed = false
  private engineError: string | undefined
  private goingBack: Promise<void> | null = null
  /** New settings wait for a running request. */
  private pending = false
  private applyTimer: NodeJS.Timeout | undefined

  private client: RouterClient | null = null
  private follow: AbortController | null = null
  private active: Plan | null = null
  private router = new Map<string, RouterModel>()
  private routerAt = 0
  private routerRead: Promise<void> | null = null
  private apiKey = ''
  private keyRead: Promise<string> | null = null
  /** Stops that wait for their turn in `serial`: no start goes on, or begins, before they had it. */
  private stops = 0

  private readonly downloads = new Map<string, Download>()
  private readonly loadProgress = new Map<string, number>()
  private readonly loadErrors = new Map<string, string>()
  /** Stopped by the owner while they load: not a failure. */
  private readonly unloading = new Set<string>()
  private readonly promptProgress = new Map<string, number>()
  private readonly speeds = new Map<string, number>()
  /** Tokens each request can use with the present options, and as the loaded models have it. */
  private readonly contexts = new Map<string, number>()
  private readonly loadedContexts = new Map<string, number>()
  /** Full size of the downloads since the start of the daemon, for the paused ones. */
  private readonly downloadSizes = new Map<string, number>()
  private readonly handedOver = new Map<string, number>()
  private readonly lastUsed = new Map<string, number>()
  /** Requests that wait until there is memory for their model, in turn. */
  private readonly waiting: { model: string }[] = []
  /** Measured by the system, by model. */
  private processes = new Map<string, number>()
  private memoryRead: { at: number; value: Promise<SystemMemory | undefined> } | null = null
  private readonly facts = new Map<string, { value?: GgufFacts; read: Promise<GgufFacts> }>()
  /** Deleted while the engine was starting their download. */
  private readonly discarded = new Set<string>()
  private benchmarking: { id: string; plain: boolean } | null = null

  private disk: { at: number; value: Promise<Disk> } | null = null
  private diskScans = 0
  /** What `onInstalled` got last. */
  private reported: string | undefined
  private freeDisk: { at: number; value: Promise<number | undefined> } | null = null
  private found: { at: number; value: Promise<LocalModelsState['foundFolders']> } | null = null
  /** The last token the store gave: one that locks later must not restart the engine without it. */
  private token: string | undefined
  /** Stored options that cannot be used, as logged last. */
  private loggedProblems = ''
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly deps: LocalModelsDeps) {
    this.folder = join(deps.userDataDir, 'local-models')
    this.engineRoot = join(this.folder, 'engine')
    this.system = deps.system ?? { platform: platform(), arch: arch(), cpu: cpus()[0]?.model.trim() ?? '', cores: cpus().length, ramBytes: totalmem() }
    this.fetchImpl = deps.fetch ?? ((...args) => fetch(...args))
    const run = deps.run ?? defaultRun
    // A shutdown does not wait for a program.
    this.run = (file, args, opts) => run(file, args, { ...opts, signal: this.closing.signal })
    this.catalog = deps.catalog ?? createCatalog({ fetch: this.fetchImpl, getToken: () => this.readToken() })
    this.process = new EngineProcess({
      spawn: deps.spawn ?? nodeSpawn,
      fetch: this.fetchImpl,
      run,
      platform: this.system.platform,
      pidFile: pidFilePath(this.folder),
      onCrash: (message) => this.onCrash(message),
    })
    this.ready = this.init()
  }

  private async init(): Promise<void> {
    await this.process.stopLeftover()
    await removeUnfinishedInstalls(this.engineRoot)
    this.current = await readCurrentEngine(this.engineRoot, this.system.platform)
    // No engine runs here yet.
    if (this.current) await removeOtherEngines(this.engineRoot, this.current)
    await this.readToken()
    await this.readDevices()
    this.optionProblems()
    // contextLimit answers from here before the engine starts for the first time.
    await this.installed().then((models) => Promise.all(models.map((m) => this.contextOf(m)))).catch(() => {})
  }

  // ---- Settings, hardware, disk ---------------------------------------------

  private get settings(): LocalModelsSettings {
    return readSettings(this.deps.settings.get(LOCAL_MODELS_SETTINGS_KEY))
  }

  private get modelsDir(): string {
    return this.settings.modelsDir ?? join(this.folder, 'models')
  }

  private get hardware(): LocalHardware {
    const { device, memoryLimitGb } = this.settings
    return describeHardware(this.system, this.gpus, device, memoryLimitGb)
  }

  /** A locked store throws or gives nothing; only `token.set` removes a token. */
  private async readToken(): Promise<string | undefined> {
    try {
      this.token = await this.deps.token.get() || this.token
    } catch { /* locked */ }
    return this.token
  }

  private readDevices(): Promise<void> {
    const read = async (): Promise<void> => {
      const { current } = this
      const gpus = current ? await listDevices(this.exe(), this.run) : undefined
      if (this.closing.signal.aborted) return
      // Apple silicon always has a GPU: an empty list is a failure there too.
      const missing = current !== null && (gpus === undefined || (gpus.length === 0 && isAppleSilicon(this.system)))
      this.gpus = missing ? undefined : gpus
      this.devicesError = !missing ? undefined : isAppleSilicon(this.system)
        ? 'The engine did not find the GPU. ADF looks again in a minute; until then the engine chooses, and models can be slow.'
        : 'The engine could not list the GPUs, so models run on the CPU. ADF looks again in a minute.'
    }
    this.devicesRead = { at: Date.now(), done: read() }
    return this.devicesRead.done
  }

  /** Looks for the GPU again when the last try failed. */
  private async retryDevices(): Promise<void> {
    if (!this.devicesError || Date.now() - this.devicesRead!.at < DEVICES_RETRY_MS) return
    await this.readDevices()
    if (this.devicesError) return
    this.contexts.clear()
    this.applySoon()
  }

  /** Stored options that readSettings leaves out, by model. */
  private optionProblems(): Map<string, string> {
    const problems = unusableOptions(this.deps.settings.get(LOCAL_MODELS_SETTINGS_KEY))
    const text = [...problems].map(([id, problem]) => `${id}: ${problem}`).join('\n')
    if (text && text !== this.loggedProblems) console.warn(`[Local models] ${text}`)
    this.loggedProblems = text
    return problems
  }

  private exe(): string {
    return engineExecutable(this.engineRoot, this.current!.version, this.system.platform)
  }

  private get pinned(): EngineAsset | null {
    return pinnedEngineAsset(this.system.platform, this.system.arch)
  }

  private readDisk(): Promise<Disk> {
    if (!this.disk || Date.now() - this.disk.at > DISK_TTL_MS) {
      const { folders } = this.settings
      const dir = this.modelsDir
      const scan = ++this.diskScans
      const value = Promise.all([scanCachedModels(dir), readUnfinishedDownloads(dir), scanFolders(folders)])
        .then(([cached, unfinished, found]): Disk => ({ cached, unfinished, folders: found }))
      // An older scan can end after a newer one.
      void value.then((disk) => { if (scan === this.diskScans) this.reportInstalled(disk) }, () => {})
      this.disk = { at: Date.now(), value }
    }
    return this.disk.value
  }

  private reportInstalled(disk: Disk): void {
    if (!this.deps.onInstalled || this.closing.signal.aborted) return
    const ids = this.pinned ? installedOf(disk).map((model) => model.id) : []
    // Nobody keeps the list while local models are off: report it again after that.
    const key = JSON.stringify([this.settings.enabled, ids])
    if (key === this.reported) return
    this.reported = key
    try {
      this.deps.onInstalled(ids)
    } catch (err) {
      console.warn('[Local models] The list of installed models was not taken:', err instanceof Error ? err.message : err)
    }
  }

  private forgetDisk(): void {
    this.disk = null
    this.freeDisk = null
  }

  private freeDiskOf(folder: string): Promise<number | undefined> {
    return (this.deps.freeDisk ?? defaultFreeDisk)(folder).catch(() => undefined)
  }

  private readFreeDisk(): Promise<number | undefined> {
    if (!this.freeDisk || Date.now() - this.freeDisk.at > DISK_TTL_MS) this.freeDisk = { at: Date.now(), value: this.freeDiskOf(this.modelsDir) }
    return this.freeDisk.value
  }

  private readFoundFolders(): Promise<LocalModelsState['foundFolders']> {
    if (!this.found || Date.now() - this.found.at > FOUND_FOLDERS_TTL_MS) {
      const known = [...this.settings.folders, this.modelsDir]
      this.found = { at: Date.now(), value: findModelFolders(this.deps.homeDir ?? homedir(), known).catch(() => []) }
    }
    return this.found.value
  }

  private async installed(): Promise<Installed[]> {
    return installedOf(await this.readDisk())
  }

  private readFacts(path: string, sizeBytes: number): { value?: GgufFacts; read: Promise<GgufFacts> } {
    const key = `${path}|${sizeBytes}`
    let entry = this.facts.get(key)
    if (!entry) {
      const created: { value?: GgufFacts; read: Promise<GgufFacts> } = {
        read: this.catalog.facts(path).catch(() => ({})).then((value) => { created.value = value; return value }),
      }
      entry = created
      this.facts.set(key, entry)
    }
    return entry
  }

  /** Known once the facts of the model are read. */
  private hasDraftHead(model: Installed): boolean {
    return this.readFacts(model.path, model.sizeBytes).value?.draftHead === true
  }

  private optionsOf(id: string): LocalModelOptions {
    const options = this.settings.models[id] ?? {}
    return this.benchmarking?.id === id && this.benchmarking.plain ? { ...options, speculative: false } : options
  }

  private fitInput(model: Installed, facts: GgufFacts): Omit<Parameters<typeof estimateFit>[0], 'context'> {
    const { parallel } = this.settings
    const options = this.optionsOf(model.id)
    const { kvCache = 'f16', advanced } = options
    const builtInDraft = !model.draft && draftsTokens(options, { file: false, builtIn: facts.draftHead === true })
    return { facts, sizeBytes: model.sizeBytes, sidecarBytes: model.sidecarBytes, builtInDraft, kvCache, parallel, cacheRamMib: cacheRamOf(advanced), hardware: this.hardware }
  }

  /** Tokens each request can use once the model loads. */
  private async contextOf(model: Installed): Promise<number> {
    const facts = await this.readFacts(model.path, model.sizeBytes).read
    const context = this.optionsOf(model.id).context ?? automaticContext(this.fitInput(model, facts))
    this.contexts.set(model.id, facts.contextLength ? Math.min(context, facts.contextLength) : context)
    return context
  }

  // ---- Engine ---------------------------------------------------------------

  /** One change to the engine at a time. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work, work)
    this.queue = result.catch(() => {})
    return result
  }

  private requireUsable(): void {
    if (this.closing.signal.aborted) throw new LocalModelsError('engine_failed', 'The daemon is stopping.')
    if (!this.pinned) throw new LocalModelsError('unsupported_platform', `Local models do not run on this machine (${this.system.platform} ${this.system.arch}).`)
    if (!this.settings.enabled) throw new LocalModelsError('disabled', 'Local models are off. Turn them on in Settings, or with: adf models settings enabled=on')
  }

  private requireEngine(): void {
    this.requireUsable()
    if (!this.current) throw new LocalModelsError('engine_not_installed', 'The engine that runs local models is not installed. Install it in Settings, or with: adf models engine install')
  }

  /** `foldersOnly`: without the downloaded models, for the start of the engine (writePreset). */
  private async plan(foldersOnly = false): Promise<Plan> {
    const settings = this.settings
    const token = await this.readToken()
    const models = (await this.installed()).filter((model) => !(foldersOnly && model.cached))
    const contexts = await Promise.all(models.map((model) => this.contextOf(model)))
    const preset = buildPreset({
      parallel: settings.parallel,
      idleMinutes: settings.idleMinutes,
      ramBytes: this.hardware.limitBytes ?? this.system.ramBytes,
      device: deviceOption(this.system, this.gpus, settings.device),
    }, models.map((model, i) => ({
      id: model.id,
      options: this.optionsOf(model.id),
      context: contexts[i],
      ...(model.folder && { files: { model: model.folder.path, mmproj: model.folder.mmproj } }),
      ...(model.draft && { draft: { kind: model.draft, path: model.folder?.draft?.path } }),
      draftHead: this.hasDraftHead(model),
    })))
    const launch: EngineLaunch = {
      exe: this.exe(),
      port: settings.port,
      maxLoaded: settings.maxLoaded,
      presetPath: join(this.folder, 'models.ini'),
      modelsDir: this.modelsDir,
      apiKey: this.apiKey,
      hfToken: token,
      // With one model at a time the count is the limit already, and the engine would measure every model for it.
      ...(settings.maxLoaded > 1 && this.hardware.backend !== 'cpu' && { memoryMarginMib: 1024 }),
    }
    return { preset, launch, launchKey: JSON.stringify(launch) }
  }

  /** In `serial`. Starts the engine when it does not run. */
  private async ensureStarted(): Promise<RouterClient> {
    this.requireEngine()
    if (this.client && this.process.running) return this.client
    if (this.stops > 0) throw new LocalModelsError('engine_failed', 'The engine was stopped.')
    this.process.assertMayStart(this.engineError)
    this.starting = true
    try {
      return await this.launch()
    } catch (err) {
      this.failed = true
      this.engineError = err instanceof Error ? err.message : String(err)
      throw err instanceof LocalModelsError ? err : new LocalModelsError('engine_failed', this.engineError)
    } finally {
      this.starting = false
    }
  }

  /** One read for everybody: two at the same time would each make a key. */
  private async readKey(): Promise<string> {
    this.keyRead ??= loadEngineKey(join(this.folder, 'engine-key'))
    try {
      this.apiKey = await this.keyRead
    } catch (err) {
      this.keyRead = null
      throw err
    }
    return this.apiKey
  }

  private async launch(): Promise<RouterClient> {
    await this.readKey()
    await this.retryDevices()
    await mkdir(this.modelsDir, { recursive: true }).catch((err: unknown) => {
      throw new LocalModelsError('engine_failed', `The models folder ${this.modelsDir} cannot be used: ${reason(err)}. Choose another one in Settings.`)
    })
    const plan = await this.plan(true)
    await replaceFileStrictAsync(plan.launch.presetPath, plan.preset.text)
    if (this.stops > 0) throw new LocalModelsError('engine_failed', 'The engine was stopped.')
    let origin: string
    try {
      origin = await this.process.start(plan.launch)
    } catch (err) {
      return await this.launchBefore(err)
    }
    if (this.closing.signal.aborted) {
      await this.process.stop()
      throw new LocalModelsError('engine_failed', 'The daemon is stopping.')
    }
    this.active = plan
    const client = new RouterClient(origin, this.apiKey, this.fetchImpl)
    this.client = client
    try {
      await this.writePreset(client, await this.plan())
      // It ended meanwhile, or the daemon stops: nothing would ever end the event stream below.
      if (this.client !== client) throw new LocalModelsError('engine_failed', this.engineError ?? 'The engine stopped while it started.')
    } catch (err) {
      this.disconnect()
      await this.process.stop()
      // It refused the preset, for example an option that this version does not have.
      if (err instanceof RouterError && err.status !== 0) return await this.launchBefore(engineError(err))
      throw engineError(err)
    }
    this.failed = false
    this.engineError = undefined
    this.pending = false
    this.follow = new AbortController()
    void client.follow((event) => this.onEvent(event), this.follow.signal)
    return client
  }

  /** Starts the engine from before the update, when there is one; else `err` stands. */
  private async launchBefore(err: unknown): Promise<RouterClient> {
    const { version, previous } = this.current!
    if (!previous || this.stops > 0 || this.closing.signal.aborted) throw err
    await this.useEngineBefore()
    const client = await this.launch()
    this.engineError = `Engine ${version} did not start, so ADF uses ${previous} again. ${err instanceof Error ? err.message : String(err)}`
    return client
  }

  private async useEngineBefore(): Promise<void> {
    this.current = await revertEngine(this.engineRoot, this.current!)
    await this.readDevices()
    this.process.forgetCrashes()
    this.contexts.clear()
  }

  /** What a model's load depends on, except the engine. */
  private loadSettings(id: string): string {
    const { parallel, device, models, memoryLimitGb } = this.settings
    return JSON.stringify([parallel, device, models[id] ?? {}, ...(memoryLimitGb > 0 ? [memoryLimitGb] : [])])
  }

  /** A model that a request waits for loaded: until the engine begins with the request, it looks idle. */
  private noteStarting(id: string): void {
    if (this.handedOver.has(id)) this.handedOver.set(id, Date.now())
  }

  /** A model loaded: after an update the engine before it is not needed any more. */
  private noteLoaded(id: string): void {
    if (!this.current || !this.active) return
    const { exe } = this.active.launch
    const settings = this.loadSettings(id)
    const known = (): boolean => this.current!.loaded?.[id] === settings && !(this.current!.previous && exe === this.exe())
    if (known()) return
    void this.serial(async () => {
      if (!this.current || known() || this.active?.launch.exe !== exe) return
      this.current = await recordLoaded(this.engineRoot, this.current, basename(dirname(exe)), id, settings)
    }).catch(() => {})
  }

  /**
   * A model did not load. The engine before the update comes back only when
   * this model loaded there with the same settings; any other failure can be
   * the model's own.
   */
  private noteLoadFailure(id: string, why: string): void {
    const { current, active } = this
    if (!current?.previous || active?.launch.exe !== this.exe() || current.loaded?.[id] !== this.loadSettings(id) || this.goingBack || this.closing.signal.aborted) return
    this.goingBack = this.serial(async () => {
      const { version, previous } = this.current!
      await this.restart(() => this.useEngineBefore())
      this.engineError = `Engine ${version} could not load ${id}, which loaded with ${previous}, so ADF uses ${previous} again. ${why}`
    }).catch(() => {}).finally(() => { this.goingBack = null })
  }

  /** In `serial`. Downloads that run go on after it, or stop with the reason when the engine does not start. */
  private async restart(between?: () => Promise<void>): Promise<void> {
    const downloads = await this.stopEngine(true)
    try {
      await between?.()
      await this.ensureStarted()
    } catch (err) {
      for (const id of downloads) this.stopDownload(id, err)
      throw err
    }
    for (const id of downloads) void this.beginDownload(id).catch((err: unknown) => this.stopDownload(id, err))
  }

  /**
   * Gives the engine a new preset file. A downloaded model must be known to the
   * engine before the file names it: otherwise it counts as the file's own
   * model until the engine stops, and the engine refuses to delete it.
   */
  private async writePreset(client: RouterClient, next: Plan): Promise<void> {
    const before = this.active!.preset.sections
    if ([...next.preset.sections.keys()].some((id) => !before.has(id))) await client.models({ reload: true })
    await replaceFileStrictAsync(next.launch.presetPath, next.preset.text)
    const models = await client.models({ reload: true })
    if (this.client !== client) return
    this.active = next
    this.setRouter(models)
  }

  private disconnect(): void {
    this.follow?.abort()
    this.follow = null
    this.client = null
    this.active = null
    this.pending = false
    clearTimeout(this.applyTimer)
    this.router.clear()
    this.loadedContexts.clear()
    this.loadProgress.clear()
    this.forgetDisk()
  }

  private onCrash(message: string): void {
    this.disconnect()
    this.failed = true
    this.engineError = message
    for (const [id, download] of this.downloads) {
      if (download.phase === 'active') this.downloads.set(id, { phase: 'stopped', error: 'The engine stopped. Continue the download.' })
    }
  }

  /** In `serial`. Downloads that run stay on disk; `again` continues them after the next start. */
  private async stopEngine(again = false): Promise<string[]> {
    const running = [...this.downloads].filter(([, download]) => download.phase === 'active').map(([id]) => id)
    for (const [id, download] of this.downloads) {
      if (again && download.phase === 'active') this.downloads.set(id, { ...download, phase: 'waiting' })
      else if (!again && download.phase === 'active') this.downloads.delete(id)
      // It would start the engine again.
      else if (!again && download.phase === 'waiting') this.stopDownload(id, new Error('The engine was stopped. Continue the download.'))
    }
    this.disconnect()
    await this.process.stop()
    return running
  }

  /** Stops the engine, also one that still starts: that can take more than a minute. */
  private async stopNow(): Promise<void> {
    this.stops++
    const { starting } = this
    if (starting) await this.process.stop().catch(() => {})
    await this.serial(async () => {
      try {
        await this.stopEngine()
        // The start that was cut off counted as one.
        if (starting) this.process.forgetCrashes()
        this.failed = false
        this.engineError = undefined
      } finally {
        this.stops--
      }
    })
  }

  /** In `serial`. Brings the engine in line with settings and disk. A model that answers a request is never cut off: the change waits. */
  private async apply(): Promise<void> {
    clearTimeout(this.applyTimer)
    if (!this.client || !this.active || !this.process.running || !this.current) {
      this.pending = false
      return
    }
    const next = await this.plan()
    const restart = next.launchKey !== this.active.launchKey
    if (!restart && next.preset.text === this.active.preset.text) {
      this.pending = false
      return
    }
    await this.readRouter(true)
    const { sections } = this.active.preset
    const affected = [...this.router.values()].filter((model) =>
      (model.status === 'loaded' || model.status === 'loading') && (restart || sections.get(model.id) !== next.preset.sections.get(model.id)))
    if (await this.anyBusy(affected, restart)) {
      this.pending = true
      this.applyTimer = setTimeout(() => { void this.serial(() => this.apply()).catch(() => {}) }, 1000)
      this.applyTimer.unref?.()
      return
    }
    if (restart) {
      await this.restart()
      return
    }
    await this.writePreset(this.client, next)
    this.pending = false
  }

  private async anyBusy(models: RouterModel[], restart: boolean): Promise<boolean> {
    const recent = [...this.handedOver].some(([id, at]) => Date.now() - at < HANDOVER_MS && (restart || models.some((model) => model.id === id)))
    if (recent || models.some((model) => model.status === 'loading')) return true
    const client = this.client!
    return (await Promise.all(models.map((model) => client.isBusy(model.id)))).includes(true)
  }

  // ---- Memory -----------------------------------------------------------------

  /** What a model takes with its context, or its files alone when the header does not say. */
  private async memoryNeed(model: Installed): Promise<number> {
    const facts = await this.readFacts(model.path, model.sizeBytes).read
    await this.contextOf(model)
    return estimateFit({ ...this.fitInput(model, facts), context: this.contexts.get(model.id)! }).bytes || model.sizeBytes + model.sidecarBytes
  }

  /**
   * In `serial`. Whether `model` can load within the owner's limit; idle
   * models leave memory for it, the one unused for longest first.
   */
  private async makeRoom(client: RouterClient, model: string): Promise<boolean> {
    const { limitBytes } = this.hardware
    if (limitBytes === undefined) return true
    await this.readRouter(true)
    if (isInMemory(this.router.get(model))) return true
    const installed = (await this.installed()).find((m) => m.id === model)
    const need = installed ? await this.memoryNeed(installed) : 0
    if (need > limitBytes) {
      throw new LocalModelsError('model_load_failed', `${model} needs about ${gibibytes(need)} with its context, and the memory limit is ${gibibytes(limitBytes)}. Choose a smaller context or quant, or raise the limit in Settings.`)
    }
    return this.freeMemory(client, limitBytes - need, model)
  }

  /**
   * In `serial`. Unloads idle models until the others take `most` bytes; false
   * when those that answer requests take more. To make room for `forModel`,
   * none leaves in that case.
   */
  private async freeMemory(client: RouterClient, most: number, forModel?: string): Promise<boolean> {
    await this.readMemory()
    // One handed over a moment ago is about to load.
    const starting = (id: string): boolean => Date.now() - (this.handedOver.get(id) ?? 0) < HANDOVER_MS
    const models = (await this.installed()).filter((m) => m.id !== forModel && (isInMemory(this.router.get(m.id)) || starting(m.id)))
    const sizes = new Map(await Promise.all(models.map(async (m) => [m.id, Math.max(await this.memoryNeed(m), this.processes.get(m.id) ?? 0)] as const)))
    let total = [...sizes.values()].reduce((sum, bytes) => sum + bytes, 0)
    const isIdle = async (id: string): Promise<boolean> => {
      if (starting(id) || this.router.get(id)?.status !== 'loaded') return false
      if (!await client.isBusy(id)) return true
      this.lastUsed.set(id, Date.now())
      return false
    }
    const states = await Promise.all([...sizes.keys()].map(async (id) => [id, await isIdle(id)] as const))
    const idle = states.filter(([, is]) => is).map(([id]) => id)
    if (forModel !== undefined && total - idle.reduce((sum, id) => sum + sizes.get(id)!, 0) > most) return false
    const order = (id: string): number => (this.settings.models[id]?.keepLoaded ? Number.MAX_SAFE_INTEGER / 2 : 0) + (this.lastUsed.get(id) ?? 0)
    for (const id of idle.sort((a, b) => order(a) - order(b))) {
      if (total <= most) break
      // Another app can have sent it a request meanwhile.
      if (!await isIdle(id)) continue
      this.unloading.add(id)
      try {
        await client.unload(id)
        total -= sizes.get(id)!
      } catch (err) {
        if (!(err instanceof RouterError)) throw err
        if (/not running/.test(err.message)) total -= sizes.get(id)!
      } finally {
        this.unloading.delete(id)
        this.routerAt = 0
      }
    }
    return total <= most
  }

  private readMemory(): Promise<SystemMemory | undefined> {
    if (!this.memoryRead || Date.now() - this.memoryRead.at > MEMORY_TTL_MS) {
      const exe = this.active?.launch.exe
      const value = Promise.all([
        readSystemMemory(this.run, this.system.platform, this.system.ramBytes),
        exe ? readModelProcesses(this.run, this.system.platform, exe) : new Map<string, number>(),
      ]).then(([memory, processes]) => {
        this.processes = processes
        return memory && { ...memory, usedBytes: inSteps(memory.usedBytes) }
      }).catch(() => undefined)
      this.memoryRead = { at: Date.now(), value }
    }
    return this.memoryRead.value
  }

  private applySoon(): void {
    void this.serial(() => this.apply()).catch((err: unknown) => {
      if (!this.failed) this.engineError = `The new settings could not be applied: ${err instanceof Error ? err.message : String(err)}`
    })
  }

  // ---- What the running engine reports ---------------------------------------

  private setRouter(models: RouterModel[]): void {
    for (const { id, status } of models) if (status === 'loaded' && this.router.get(id)?.status === 'loading') this.noteStarting(id)
    this.router = new Map(models.map((model) => [model.id, model]))
    this.routerAt = Date.now()
    this.loadedContexts.clear()
    for (const model of models) {
      if (model.contextLength && model.status === 'loaded') this.loadedContexts.set(model.id, model.contextLength)
      if (model.status !== 'loading') this.loadProgress.delete(model.id)
      if (model.status === 'loaded' || model.status === 'loading') this.loadErrors.delete(model.id)
      if (model.status === 'loaded') this.noteLoaded(model.id)
    }
  }

  /** Reads the engine's model list when it is older than ROUTER_TTL_MS. */
  private readRouter(force = false): Promise<void> {
    const client = this.client
    if (!client || (!force && Date.now() - this.routerAt < ROUTER_TTL_MS)) return Promise.resolve()
    this.routerRead ??= client.models({ timeoutMs: 10_000 })
      .then((models) => { if (this.client === client) this.setRouter(models) })
      .catch(() => {})
      .finally(() => { this.routerRead = null })
    return this.routerRead
  }

  private onEvent({ model, event, data }: RouterEvent): void {
    if (event === 'download_progress') {
      const download = this.downloads.get(model)
      if (download?.phase === 'active') this.countBytes(download, downloadBytes(data))
    } else if (event === 'download_finished') {
      this.downloads.delete(model)
      this.forgetDisk()
      // The new model gets its options before anybody uses it.
      this.applySoon()
    } else if (event === 'download_failed') {
      this.forgetDisk()
      if (!this.downloads.has(model)) return
      if (data.stopped === true) this.downloads.delete(model)
      else this.stopDownload(model, new LocalModelsError('network', this.downloadFailure(model)))
    } else if (event === 'status_change' || event === 'model_status') {
      this.routerAt = 0
      const fraction = loadFraction(data)
      if (data.status === 'loading' && fraction !== undefined) this.loadProgress.set(model, fraction)
      if (data.status === 'loaded') {
        this.noteLoaded(model)
        this.noteStarting(model)
        // The next read must not count it as loaded a second time.
        const known = this.router.get(model)
        if (known) this.router.set(model, { ...known, status: 'loaded' })
      }
      if (data.status === 'unloaded' && typeof data.exit_code === 'number' && data.exit_code !== 0 && !this.unloading.has(model)) {
        const why = this.loadFailure()
        this.loadErrors.set(model, why)
        this.noteLoadFailure(model, why)
      }
    } else {
      this.routerAt = 0
    }
  }

  private countBytes(download: Download, bytes: { doneBytes: number; totalBytes: number }): void {
    const now = Date.now()
    // The engine lists a file once it starts; until then the catalog's size is the better total.
    const totalBytes = Math.max(bytes.totalBytes, download.progress?.totalBytes ?? 0)
    let bytesPerSecond = download.progress?.bytesPerSecond
    if (!download.mark) download.mark = { at: now, bytes: bytes.doneBytes }
    else if (now - download.mark.at >= 1000) {
      const speed = Math.max(0, bytes.doneBytes - download.mark.bytes) / ((now - download.mark.at) / 1000)
      bytesPerSecond = Math.round(bytesPerSecond === undefined ? speed : bytesPerSecond * 0.7 + speed * 0.3)
      download.mark = { at: now, bytes: bytes.doneBytes }
    }
    download.progress = { doneBytes: bytes.doneBytes, totalBytes, ...(bytesPerSecond !== undefined && { bytesPerSecond }) }
  }

  private downloadFailure(model: string): string {
    const line = this.process.lines().reverse().find((l) => l.includes('download failed for model')) ?? ''
    const status = /status code: (-?\d+)/.exec(line)?.[1]
    if (status === '401' || status === '403') return gatedMessage(model)
    return `The download stopped${status && Number(status) > 0 ? `: Hugging Face answered ${status}` : ''}. Check the internet connection and continue it.`
  }

  /** The engine's own words for a load that failed. */
  private loadFailure(): string {
    const lines = this.process.lines().reverse()
    const error = lines.find((line) => /\b(error|failed|unable|not enough|out of memory|invalid)\b/i.test(line) && !/exiting due to|cleaning up|failed to load$/i.test(line))
    const text = error?.replace(/^(\[\d+\]\s*)?([\d.]+\s+)?([A-Z]\s+)?/, '').trim().slice(0, 300)
    return `The model did not load${text ? `: ${text}` : ''}. A smaller context or a smaller quant needs less memory.`
  }

  // ---- State ------------------------------------------------------------------

  private engineInfo(): EngineInfo {
    const { pinned, current, process } = this
    const info: EngineInfo = {
      status: !pinned ? 'unsupported'
        : this.installing ? 'installing'
          : !current ? 'not-installed'
            : this.starting ? 'starting'
              : process.running ? 'running'
                : this.failed ? 'failed' : 'stopped',
      pinnedVersion: PINNED_ENGINE_VERSION,
    }
    if (current) info.version = current.version
    if (pinned && !current) info.downloadBytes = pinned.sizeBytes
    if (current && !this.installing) {
      const build = engineBuild(current.version)
      const update = this.newest && engineBuild(this.newest.version) > Math.max(build, engineBuild(PINNED_ENGINE_VERSION)) ? this.newest
        : pinned && build < engineBuild(pinned.version) ? pinned : null
      if (update) info.update = { version: update.version, tested: update.version === PINNED_ENGINE_VERSION, downloadBytes: update.sizeBytes }
    }
    if (this.installing?.progress) info.progress = this.installing.progress
    if (process.origin) {
      info.url = `${process.origin}/v1`
      if (process.portTaken) info.portTaken = true
    }
    if (this.pending) info.pending = true
    const errors = [this.engineError, this.devicesError].filter((error) => error !== undefined)
    if (errors.length > 0) info.error = errors.join(' ')
    return info
  }

  private describe(model: Installed, problem: string | undefined): LocalModel {
    const { cached, folder } = model
    const facts = this.readFacts(model.path, model.sizeBytes).value
    const options = this.settings.models[model.id] ?? {}
    const live = this.router.get(model.id)
    const download = this.downloads.get(model.id)
    const status = download && download.phase !== 'stopped' ? 'downloading'
      : live?.status === 'loading' || live?.status === 'loaded' ? live.status
        : live?.failed ? 'failed' : 'unloaded'
    const context = this.contextLimit(model.id)
    const repo = cached?.repo ?? folder?.repo
    const quant = cached?.quant ?? folder?.quant
    const error = status === 'failed' ? this.loadErrors.get(model.id) ?? this.loadFailure() : problem
    const promptProgress = this.promptProgress.get(model.id)
    const progress = this.loadProgress.get(model.id)
    const fit = facts && context !== undefined ? estimateFit({ ...this.fitInput(model, facts), context }) : undefined
    return {
      id: model.id,
      name: cached ? cached.repo.split('/')[1].replace(/-GGUF$/i, '') : folder!.name,
      source: cached ? 'download' : 'folder',
      path: model.path,
      ...(repo && { repo }),
      ...(quant && { quant }),
      status,
      ...(error && { error }),
      ...(status === 'downloading' && download?.progress && { progress: download.progress }),
      ...(status === 'loading' && progress !== undefined && { loadProgress: progress }),
      ...(promptProgress !== undefined && { promptProgress }),
      sizeBytes: model.sizeBytes,
      ...(facts && { facts }),
      vision: model.vision,
      ...(model.draft && { draft: model.draft }),
      ...(fit && { fit }),
      ...((status === 'loaded' || status === 'loading') && { memoryBytes: Math.max(fit?.bytes || model.sizeBytes, this.processes.get(model.id) ?? 0) }),
      ...(this.waiting.some((w) => w.model === model.id) && { waitsForMemory: true }),
      ...(context !== undefined && { context }),
      options,
      ...(this.speeds.has(model.id) && { tokensPerSecond: this.speeds.get(model.id) }),
      ...(repo && TESTED_REPOS.has(repo) && { tested: true }),
    }
  }

  private async models(): Promise<LocalModel[]> {
    const { unfinished, folders } = await this.readDisk()
    const installed = await this.installed()
    const known = new Set(installed.map((model) => model.id))
    // Contexts of new models; the first answer waits for their headers.
    await Promise.all(installed.filter((model) => !this.contexts.has(model.id)).map((model) => this.contextOf(model)))
    const problems = this.optionProblems()
    const list = installed.map((model) => this.describe(model, problems.get(model.id)))
    const partial = new Map(unfinished.filter((d) => !known.has(d.id)).map((d) => [d.id, d.doneBytes]))
    for (const id of new Set([...this.downloads.keys(), ...partial.keys()])) {
      if (known.has(id)) continue
      const download = this.downloads.get(id)
      const [repo, quant] = id.split(':')
      const progress = download?.progress ?? (partial.has(id) ? { doneBytes: partial.get(id)!, totalBytes: this.downloadSizes.get(id) ?? 0 } : undefined)
      list.push({
        id, name: repo.split('/').at(-1)!.replace(/-GGUF$/i, ''), source: 'download', repo, ...(quant && { quant }),
        status: download && download.phase !== 'stopped' ? 'downloading' : 'paused',
        ...(download?.error && { error: download.error }),
        ...(progress && { progress }),
        vision: false,
        options: this.settings.models[id] ?? {},
        ...(TESTED_REPOS.has(repo) && { tested: true }),
      })
    }
    for (const folder of folders) {
      if (!folder.error) continue
      list.push({
        id: folder.id, name: folder.name, source: 'folder', path: folder.path, ...(folder.repo && { repo: folder.repo }), ...(folder.quant && { quant: folder.quant }),
        status: 'failed', error: folder.error, sizeBytes: folder.sizeBytes, vision: folder.mmproj !== undefined, options: {},
      })
    }
    return list
  }

  /** Clients ask for it all the time: it reads the disk and the running engine, and sends nothing to the internet. */
  private async state(): Promise<LocalModelsState> {
    await this.ready
    void this.retryDevices()
    // A busy engine answers late: show what is known then.
    let timer: NodeJS.Timeout | undefined
    await Promise.race([this.readRouter(), new Promise<void>((r) => { timer = setTimeout(r, 1500) })])
    clearTimeout(timer)
    this.reconcileDownloads()
    const memory = await this.readMemory()
    const [models, freeDiskBytes, foundFolders] = await Promise.all([this.models(), this.readFreeDisk(), this.readFoundFolders()])
    return {
      settings: this.settings,
      engine: this.engineInfo(),
      hardware: this.hardware,
      models,
      modelsDir: this.modelsDir,
      ...(memory && { memory }),
      ...(freeDiskBytes !== undefined && { freeDiskBytes }),
      foundFolders,
      hasHfToken: this.token !== undefined,
    }
  }

  /** The event stream can break: a download the engine no longer lists as running has ended. */
  private reconcileDownloads(): void {
    if (!this.client || this.routerAt === 0) return
    for (const [id, download] of this.downloads) {
      // The engine lists a download only once it has read the repository.
      if (download.phase !== 'active' || download.starting || !download.mark || Date.now() - download.mark.at < 10_000) continue
      if (this.router.get(id)?.status === 'downloading') continue
      this.downloads.delete(id)
      this.forgetDisk()
      this.applySoon()
    }
  }

  private async catalogContext(): Promise<CatalogContext> {
    return { hardware: this.hardware, installed: (await this.installed()).map((model) => model.id), parallel: this.settings.parallel, engineVersion: this.current?.version }
  }

  // ---- Engine install -----------------------------------------------------------

  private install(version?: string): Promise<void> {
    const pinned = this.pinned
    if (!pinned) this.requireUsable()
    const asset = version === undefined || version === pinned!.version ? pinned! : this.newest?.version === version ? this.newest : null
    if (!asset) throw new LocalModelsError('bad_request', `Engine ${version} is not offered. Check for updates first, or install ${PINNED_ENGINE_VERSION}.`)
    if (this.installing) return this.installing.done
    if (this.current?.version === asset.version) return Promise.resolve()
    // After an update the engine before it runs until its requests are done.
    if (this.active && basename(dirname(this.active.launch.exe)) === asset.version) {
      throw new LocalModelsError('engine_busy', `Engine ${asset.version} still answers a request. Install it again when that is done.`)
    }
    const work = async (): Promise<void> => {
      try {
        // The engine's own folder: the models can be on another disk.
        const free = await this.freeDiskOf(this.engineRoot)
        // The archive and its unpacked files.
        if (free !== undefined && free < asset.sizeBytes * 5) throw new LocalModelsError('not_enough_disk', `The engine needs ${gigabytes(asset.sizeBytes * 5)} of free disk space; ${gigabytes(free)} is free.`)
        this.current = await installEngine({
          asset, root: this.engineRoot, platform: this.system.platform, fetch: this.fetchImpl, run: this.run, signal: this.closing.signal,
          onProgress: (progress) => { if (this.installing) this.installing.progress = progress },
        })
        this.engineError = undefined
        this.failed = false
        this.process.forgetCrashes()
        await this.readDevices()
        this.contexts.clear()
      } catch (err) {
        this.engineError = err instanceof Error ? err.message : String(err)
        throw err
      } finally {
        this.installing = null
        this.forgetDisk()
      }
      // A running engine changes over when no request runs.
      this.applySoon()
    }
    this.installing = { done: Promise.resolve() }
    const done = work()
    this.installing.done = done
    // Its result is in the state; a caller that waits gets the error too.
    done.catch(() => {})
    return done
  }

  // ---- Downloads ------------------------------------------------------------------

  private stopDownload(id: string, err: unknown): void {
    const download = this.downloads.get(id)
    if (!download) return
    this.downloads.set(id, { phase: 'stopped', error: err instanceof Error ? err.message : String(err), ...(download.progress && { progress: { doneBytes: download.progress.doneBytes, totalBytes: download.progress.totalBytes } }) })
  }

  private async download(model: string): Promise<void> {
    this.requireUsable()
    const disk = await this.readDisk()
    if (disk.folders.some((folder) => folder.id === model)) return
    const id = canonicalModelId(model)
    if (!id) throw new LocalModelsError('bad_request', `${JSON.stringify(model).slice(0, 120)} is not a model id. Use <owner>/<repository>:<quant>, for example Qwen/Qwen3-0.6B-GGUF:Q8_0.`)
    if (disk.cached.some((cached) => cached.id === id)) return
    const running = this.downloads.get(id)
    if (running && running.phase !== 'stopped') return
    this.discarded.delete(id)
    this.downloads.set(id, { phase: 'waiting', ...(running?.progress && { progress: running.progress }) })
    if (!this.current || this.installing) {
      // The engine comes first; the state shows both.
      let installed: Promise<void>
      try {
        installed = this.install()
      } catch (err) {
        this.downloads.delete(id)
        throw err
      }
      void installed.then(() => this.beginDownload(id)).catch((err: unknown) => this.stopDownload(id, err))
      return
    }
    try {
      await this.beginDownload(id)
    } catch (err) {
      // Bytes already on disk keep it in the list.
      this.downloads.delete(id)
      throw err
    }
  }

  private async beginDownload(id: string): Promise<void> {
    const download = this.downloads.get(id)
    if (download?.phase !== 'waiting') return
    const repo = id.slice(0, id.lastIndexOf(':'))
    const [client, detail] = await Promise.all([
      // Paused, or the engine was stopped, while it waited.
      this.serial(async () => (this.downloads.get(id) === download ? this.ensureStarted() : null)),
      this.catalogContext().then((ctx) => this.catalog.detail(repo, ctx)).catch((err: unknown) => err instanceof Error ? err : new Error(String(err))),
    ])
    if (!client) return
    if (detail instanceof LocalModelsError && (detail.code === 'model_not_found' || detail.code === 'gated')) throw detail
    const known = detail instanceof Error ? undefined : detail
    if (known?.files.length === 0) throw new LocalModelsError('model_not_found', `${repo} has no model that ADF can download. Choose another repository.`)
    if (known?.gated && !this.token) throw new LocalModelsError('gated', gatedMessage(id))
    const doneBytes = (await this.readDisk()).unfinished.find((d) => d.id === id)?.doneBytes ?? 0
    const sizeBytes = known?.files.find((file) => canonicalModelId(file.model) === id)?.sizeBytes
    this.freeDisk = null
    const free = await this.readFreeDisk()
    if (sizeBytes !== undefined && free !== undefined && free < sizeBytes - doneBytes + DISK_RESERVE) {
      throw new LocalModelsError('not_enough_disk', `${id} needs ${gigabytes(sizeBytes - doneBytes)} and ${gigabytes(free)} is free on the disk of ${this.modelsDir}. Free some space, or choose another folder in Settings.`)
    }
    // Paused or deleted meanwhile.
    if (this.downloads.get(id) !== download) return
    // One draft head at most: the engine would load a second one for nothing.
    const draft = DRAFT_KINDS.find((kind) => known?.sidecars.includes(kind))
    download.progress = { doneBytes: Math.max(doneBytes, download.progress?.doneBytes ?? 0), totalBytes: sizeBytes ?? 0 }
    download.mark = { at: Date.now(), bytes: doneBytes }
    if (sizeBytes !== undefined) this.downloadSizes.set(id, sizeBytes)
    download.phase = 'active'
    download.starting = true
    try {
      await client.download(id, ['mmproj', ...(draft ? [draft] : [])])
      download.mark.at = Date.now()
    } catch (err) {
      const running = err instanceof RouterError && /already downloading/.test(err.message)
      // Nobody waits for it any more, or a new start has its own result.
      if (!running && this.downloads.get(id) !== download) return
      if (!running) throw this.downloadError(id, err, known?.gated === true)
    } finally {
      download.starting = false
    }
    // Paused or deleted before the engine answered: it downloads now, and nobody shows it. One that was started again goes on.
    if (this.downloads.has(id) || this.client !== client) return
    const discard = this.discarded.delete(id)
    await (discard ? client.remove(id) : client.unload(id)).catch(() => { /* it ended by itself */ })
    this.forgetDisk()
  }

  private downloadError(id: string, err: unknown, gated: boolean): LocalModelsError {
    if (!(err instanceof RouterError)) return new LocalModelsError('network', `The download did not start: ${reason(err)}.`)
    if (/shares files/.test(err.message)) return new LocalModelsError('engine_busy', `${id} shares files with a download that is running. Start it when that one is done.`)
    if (gated || /401|403/.test(err.message)) return new LocalModelsError('gated', gatedMessage(id))
    if (/resolves no file/.test(err.message)) return new LocalModelsError('model_not_found', `Hugging Face has no file for ${id}. Check the repository and the quant.`)
    return new LocalModelsError('network', `The download did not start: ${err.message}. Check the internet connection and try again.`)
  }

  private async pause(id: string): Promise<void> {
    const model = canonicalModelId(id) ?? id
    const download = this.downloads.get(model)
    if (!download) return
    this.downloads.delete(model)
    // One that starts is stopped by beginDownload, as soon as the engine knows it.
    if (download.phase !== 'active' || download.starting || !this.client) return
    await this.client.unload(model).catch((err: unknown) => {
      // It ended by itself.
      if (!(err instanceof RouterError) || err.status === 0) throw engineError(err)
    })
    this.forgetDisk()
  }

  private async remove(model: string): Promise<void> {
    const disk = await this.readDisk()
    if (disk.folders.some((folder) => folder.id === model)) {
      throw new LocalModelsError('not_deletable', `${model} is in one of your own folders. ADF does not delete files there: delete it yourself, or remove the folder in Settings.`)
    }
    const known = (id: string): boolean => this.downloads.has(id) || disk.cached.some((m) => m.id === id) || disk.unfinished.some((d) => d.id === id)
    const canonical = canonicalModelId(model)
    const id = known(model) ? model : canonical !== null && known(canonical) ? canonical : null
    if (id === null) throw new LocalModelsError('model_not_found', `${model} is not on this machine.`)
    const onDisk = disk.cached.some((m) => m.id === id) || disk.unfinished.some((d) => d.id === id) || this.downloads.get(id)?.phase === 'active'
    if (onDisk) {
      await this.serial(async () => {
        const { client } = this
        if (!client) {
          this.downloads.delete(id)
          await deleteCachedModel(this.modelsDir, id).catch((err: unknown) => {
            throw err instanceof LocalModelsError ? err : new LocalModelsError('engine_failed', `${id} could not be deleted: ${reason(err)}. Another program may use its files in ${this.modelsDir}.`)
          }).finally(() => this.forgetDisk())
          return
        }
        // It would delete the file in the folder it still uses.
        if (this.active!.launch.modelsDir !== this.modelsDir) {
          throw new LocalModelsError('engine_busy', `The engine changes to ${this.modelsDir} when its request is done. Delete ${id} after that.`)
        }
        await this.readRouter(true)
        const live = this.router.get(id)
        if (live && await this.anyBusy(live.status === 'loaded' ? [live] : [], false)) {
          throw new LocalModelsError('engine_busy', `${id} is answering a request. Delete it when that is done.`)
        }
        const starting = this.downloads.get(id)?.starting === true
        this.downloads.delete(id)
        if (starting) this.discarded.add(id)
        this.unloading.add(id)
        try {
          // Out of the preset file first: a part there without its files is a model that cannot load.
          // The other parts stay as they are: a change that waits for a request must not reach the engine here.
          const active = this.active!
          if (active.preset.sections.has(id)) await this.writePreset(client, { ...active, preset: withoutModel(active.preset, id) })
          await client.remove(id)
        } catch (err) {
          // beginDownload deletes it once the engine knows it.
          if (!starting) throw engineError(err)
        } finally {
          this.unloading.delete(id)
          this.forgetDisk()
          this.routerAt = 0
          this.applySoon()
        }
      })
    }
    this.downloads.delete(id)
    this.contexts.delete(id)
    this.speeds.delete(id)
    this.loadErrors.delete(id)
    const { [id]: _, ...models } = this.settings.models
    this.save({ ...this.settings, models })
    if (onDisk && (await this.readDisk()).cached.some((m) => m.id === id)) {
      throw new LocalModelsError('engine_failed', `${id} could not be deleted completely. Another program may use its files in ${this.modelsDir}.`)
    }
  }

  private save(settings: LocalModelsSettings): void {
    this.deps.settings.set(LOCAL_MODELS_SETTINGS_KEY, settings)
  }

  // ---- Models -----------------------------------------------------------------------

  private async requireModel(model: string): Promise<Installed> {
    const installed = await this.installed()
    const found = installed.find((m) => m.id === model)
    if (found) return found
    const disk = await this.readDisk()
    const broken = disk.folders.find((m) => m.id === model)
    if (broken?.error) throw new LocalModelsError('model_load_failed', `${model} cannot be used. ${broken.error}`)
    if (this.downloads.has(model) || disk.unfinished.some((d) => d.id === model)) {
      throw new LocalModelsError('model_not_installed', `${model} is not downloaded completely. Continue it in Settings, or with: adf models download ${model}`)
    }
    // Ids are case-sensitive in the engine.
    const near = installed.find((m) => m.id.toLowerCase() === model.toLowerCase())
    if (near) throw new LocalModelsError('model_not_found', `There is no model ${model}. Use its exact id: ${near.id}`)
    throw new LocalModelsError('model_not_installed', canonicalModelId(model)
      ? `${model} is not on this machine. Download it in Settings, or with: adf models download ${model}`
      : `${model} is not on this machine. Its folder may be missing or no longer in the model folders. Choose another model, or add the folder in Settings.`)
  }

  /** Null: it is not its turn, or `model` has no room next to the models that answer requests. */
  private prepareNow(model: string, mayLoad: () => boolean = () => true): Promise<RouterClient | null> {
    return this.serial(async () => {
      if (!mayLoad()) return null
      const started = await this.ensureStarted()
      await this.apply()
      const client = this.client ?? started
      if (!(await this.makeRoom(client, model))) return null
      this.handedOver.set(model, Date.now())
      this.lastUsed.set(model, Date.now())
      return client
    })
  }

  private async prepare(model: string): Promise<RouterClient> {
    this.requireUsable()
    await this.ready
    await this.requireModel(model)
    const client = await this.prepareNow(model)
    if (!client) throw new LocalModelsError('engine_busy', `${model} does not fit in the memory limit of ${gibibytes(this.hardware.limitBytes ?? 0)} next to the models that answer requests. Try again when they are done, or raise the limit in Settings.`)
    return client
  }

  /** As `prepare`, for an agent: it waits for its turn. Without turns, a model in constant use would never leave. */
  private async prepareInTurn(model: string, signal?: AbortSignal): Promise<RouterClient> {
    this.requireUsable()
    await this.ready
    await this.requireModel(model)
    const turn = { model }
    const isNext = (): boolean => {
      signal?.throwIfAborted()
      const at = this.waiting.indexOf(turn)
      return this.waiting.slice(0, at < 0 ? undefined : at).every((other) => other.model === model)
    }
    try {
      for (;;) {
        const client = await this.prepareNow(model, isNext)
        if (client) return client
        if (!this.waiting.includes(turn)) this.waiting.push(turn)
        await new Promise((r) => setTimeout(r, WAIT_MS))
        signal?.throwIfAborted()
        this.requireUsable()
      }
    } finally {
      const at = this.waiting.indexOf(turn)
      if (at >= 0) this.waiting.splice(at, 1)
    }
  }

  private async load(model: string): Promise<void> {
    const client = await this.prepare(model)
    const version = this.current?.version
    /** After an update the engine before it can be back: it gets its turn. */
    const again = async (): Promise<boolean> => {
      await this.goingBack
      return this.current?.version !== version && this.client !== null
    }
    try {
      await client.load(model)
      // The engine answers when the load begins.
      for (;;) {
        await new Promise((r) => setTimeout(r, 250))
        if (this.client !== client) {
          if (await again()) return await this.load(model)
          throw new LocalModelsError('model_load_failed', `${model} did not load. ${this.engineError ?? 'The engine was stopped.'}`)
        }
        await this.readRouter(true)
        const live = this.router.get(model)
        if (live?.status === 'loading') continue
        if (live?.failed) {
          const why = this.loadErrors.get(model) ?? this.loadFailure()
          this.noteLoadFailure(model, why)
          if (await again()) return await this.load(model)
          throw new LocalModelsError('model_load_failed', why)
        }
        return
      }
    } catch (err) {
      if (err instanceof RouterError && /already running/.test(err.message)) return
      if (err instanceof RouterError && /limit reached/.test(err.message)) {
        throw new LocalModelsError('engine_busy', `${model} cannot load while the loaded models answer requests. Try again when they are done, or allow more loaded models in Settings.`)
      }
      throw engineError(err)
    } finally {
      this.handedOver.delete(model)
      await this.readRouter(true)
    }
  }

  private async unload(model: string): Promise<void> {
    await this.requireModel(model)
    if (!this.client) return
    this.unloading.add(model)
    try {
      await this.client.unload(model)
    } catch (err) {
      if (!(err instanceof RouterError) || !/not running/.test(err.message)) throw engineError(err)
    } finally {
      this.unloading.delete(model)
    }
    await this.readRouter(true)
  }

  private async setOptions(model: string, input: unknown): Promise<void> {
    const options = checkModelOptions(input)
    const disk = await this.readDisk()
    const known = this.downloads.has(model) || disk.cached.some((m) => m.id === model) || disk.unfinished.some((d) => d.id === model) || disk.folders.some((m) => m.id === model)
    if (!known) throw new LocalModelsError('model_not_found', `${model} is not on this machine.`)
    const settings = this.settings
    const { [model]: _, ...models } = settings.models
    this.save({ ...settings, models: Object.keys(options).length > 0 ? { ...models, [model]: options } : models })
    this.contexts.delete(model)
    this.loadErrors.delete(model)
    await this.serial(() => this.apply())
  }

  private async benchmark(model: string): Promise<BenchmarkResult> {
    if (this.benchmarking) throw new LocalModelsError('engine_busy', `A benchmark of ${this.benchmarking.id} is running. Start this one when it is done.`)
    this.benchmarking = { id: model, plain: false }
    try {
      const measure = async (): Promise<{ promptPerSecond: number; predictedPerSecond: number }> => {
        try {
          const client = await this.prepare(model)
          // Loads the model, so that the measurement does not include it.
          await client.complete(model, 'Hello', 1)
          return await client.complete(model, BENCHMARK_PROMPT, BENCHMARK_TOKENS)
        } catch (err) {
          throw engineError(err, this.loadErrors.get(model))
        }
      }
      const first = await measure()
      this.recordSpeed(model, first.predictedPerSecond)
      const result: BenchmarkResult = { model, promptPerSecond: first.promptPerSecond, tokensPerSecond: first.predictedPerSecond }
      const installed = await this.requireModel(model)
      if (speculativeActive({ options: this.settings.models[model] ?? {}, draft: installed.draft && { kind: installed.draft }, draftHead: this.hasDraftHead(installed) })) {
        this.benchmarking.plain = true
        this.handedOver.delete(model)
        await this.serial(() => this.apply())
        // Another request to this model runs: a comparison would measure the wrong options.
        if (!this.pending) result.withoutSpeculative = (await measure()).predictedPerSecond
      }
      return result
    } finally {
      this.benchmarking = null
      this.handedOver.delete(model)
      this.applySoon()
    }
  }

  // ---- LocalModelsService -------------------------------------------------------------

  async ensureReady(model: string, signal?: AbortSignal): Promise<{ origin: string; apiKey: string }> {
    signal?.throwIfAborted()
    const ready = this.prepareInTurn(model, signal).then((client) => ({ origin: client.origin, apiKey: this.apiKey }))
    if (!signal) return ready
    // The start goes on for the others that wait for it.
    return new Promise((resolve, reject) => {
      const abort = (): void => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      ready.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    })
  }

  contextLimit(model: string): number | undefined {
    return this.loadedContexts.get(model) ?? this.contexts.get(model)
  }

  async installedModels(): Promise<string[]> {
    if (!this.settings.enabled || !this.pinned) return []
    return (await this.installed()).map((model) => model.id)
  }

  recordSpeed(model: string, tokensPerSecond: number): void {
    this.lastUsed.set(model, Date.now())
    if (Number.isFinite(tokensPerSecond) && tokensPerSecond > 0) this.speeds.set(model, Math.round(tokensPerSecond * 10) / 10)
  }

  recordPrompt(model: string, progress: number | undefined): void {
    if (progress === undefined) this.promptProgress.delete(model)
    else this.promptProgress.set(model, progress)
  }

  async call<Op extends LocalModelsOp>(op: Op, args: LocalModelsArgs<Op>): Promise<LocalModelsResult<Op>> {
    await this.ready
    return await (this.ops[op] as (args: LocalModelsArgs<Op>) => Promise<LocalModelsResult<Op>>)(args)
  }

  private readonly ops: { [Op in LocalModelsOp]: (args: LocalModelsOps[Op]['args']) => Promise<LocalModelsOps[Op]['result']> } = {
    'state': () => this.state(),
    'settings.update': async (change) => {
      const next = changeSettings(this.settings, change)
      const most = Math.floor(describeHardware(this.system, this.gpus, next.device).maxBytes / GIB)
      if (change.memoryLimitGb && change.memoryLimitGb > most) {
        throw new LocalModelsError('bad_request', `Memory limit must be from 1 to ${most} GB on this machine, or 0 for automatic.`)
      }
      if (next.modelsDir && next.modelsDir !== this.settings.modelsDir) {
        await mkdir(next.modelsDir, { recursive: true }).catch((err: unknown) => {
          throw new LocalModelsError('bad_request', `The folder ${next.modelsDir} cannot be used: ${reason(err)}.`)
        })
      }
      for (const folder of next.folders.filter((f) => !this.settings.folders.includes(f))) {
        const info = await stat(folder).catch(() => null)
        if (!info?.isDirectory()) throw new LocalModelsError('bad_request', `There is no folder ${folder}.`)
      }
      // Another change may have been saved while the folders were checked.
      this.save(changeSettings(this.settings, change))
      this.forgetDisk()
      this.found = null
      this.contexts.clear()
      if (!next.enabled) await this.stopNow()
      else {
        await this.serial(async () => {
          await this.apply()
          const { limitBytes } = this.hardware
          if (change.memoryLimitGb === undefined || limitBytes === undefined || !this.client) return
          await this.readRouter(true)
          await this.freeMemory(this.client, limitBytes)
        })
      }
      return this.state()
    },
    'engine.install': async ({ version } = {}) => {
      this.install(version).catch(() => {})
      return this.state()
    },
    'engine.check': async () => {
      if (!this.pinned) this.requireUsable()
      this.newest = await findNewestEngine({ fetch: this.fetchImpl, platform: this.system.platform, arch: this.system.arch })
      return this.state()
    },
    'engine.start': async () => {
      this.process.forgetCrashes()
      await this.serial(() => this.ensureStarted())
      return this.state()
    },
    'engine.stop': async () => {
      await this.stopNow()
      return this.state()
    },
    'engine.log': async () => ({ lines: this.process.lines() }),
    'engine.key': async () => {
      const key = await this.readKey()
      return { url: `${this.process.origin ?? `http://127.0.0.1:${this.settings.port}`}/v1`, key }
    },
    'catalog.tested': async () => this.catalog.tested(await this.catalogContext()),
    'catalog.search': async (args) => this.catalog.search(args ?? {}, await this.catalogContext()),
    'catalog.detail': async ({ repo }) => this.catalog.detail(repo, await this.catalogContext()),
    'model.download': async ({ model }) => {
      await this.download(model)
      return this.state()
    },
    'model.pause': async ({ model }) => {
      await this.pause(model)
      return this.state()
    },
    'model.delete': async ({ model }) => {
      await this.remove(model)
      return this.state()
    },
    'model.load': async ({ model }) => {
      await this.load(model)
      return this.state()
    },
    'model.unload': async ({ model }) => {
      await this.unload(model)
      return this.state()
    },
    'model.options': async ({ model, options }) => {
      await this.setOptions(model, options)
      return this.state()
    },
    'model.benchmark': ({ model }) => this.benchmark(model),
    'token.set': async ({ token }) => {
      const value = token.trim()
      if (value !== '' && !/^hf_[A-Za-z0-9]{34,253}$/.test(value)) {
        throw new LocalModelsError('bad_request', 'This is not a Hugging Face token. Create one at https://huggingface.co/settings/tokens; it starts with hf_.')
      }
      try {
        await (value === '' ? this.deps.token.delete() : this.deps.token.set(value))
      } catch (err) {
        throw new LocalModelsError('secret_store_locked', `The token could not be stored: ${reason(err)}. Unlock the system's key store and try again.`)
      }
      this.token = value || undefined
      await this.serial(() => this.apply())
      return this.state()
    },
  }

  async close(): Promise<void> {
    this.closing.abort(new LocalModelsError('engine_failed', 'The daemon is stopping.'))
    await this.ready.catch(() => {})
    await this.installing?.done.catch(() => {})
    this.disconnect()
    await this.process.stop()
    // A start that was under way ends without its process.
    await this.queue
    await this.process.stop()
  }
}

function gatedMessage(id: string): string {
  const repo = id.slice(0, id.lastIndexOf(':'))
  return `${repo} needs an accepted licence. Accept it at https://huggingface.co/${repo}, then add a Hugging Face token in Settings, or with: adf models token`
}

/** A router failure as an error for the owner. */
function engineError(err: unknown, loadError?: string): LocalModelsError {
  if (err instanceof LocalModelsError) return err
  if (loadError || (err instanceof RouterError && /failed to load/.test(err.message))) {
    return new LocalModelsError('model_load_failed', loadError ?? 'The model did not load. The engine log has the reason.')
  }
  if (err instanceof RouterError && err.status !== 0) return new LocalModelsError('engine_failed', `The engine refused: ${err.message}`)
  return new LocalModelsError('engine_failed', `The engine does not answer: ${reason(err)}. Start it again.`)
}
