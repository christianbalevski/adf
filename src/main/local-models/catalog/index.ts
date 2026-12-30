/**
 * The model catalog: a short recommended list, search on Hugging Face, and the
 * files of one repository with an estimate of what fits this machine.
 */
import { open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { estimateFit, type MemoryFacts } from '../../../shared/local-models/fit'
import type {
  CatalogDetail, CatalogEntry, CatalogFile, CatalogPage, CatalogSort, GgufFacts, LocalHardware, LocalModelsArgs,
} from '../../../shared/types/local-models.types'
import { DRAFT_KINDS } from '../cached-models'
import { LocalModelsError } from '../contract'
import { engineBuild, PINNED_ENGINE_VERSION } from '../engine-manifest'
import { CHAT_ARCHITECTURES, OTHER_ARCHITECTURES, SIDECAR_ARCHITECTURES } from './architectures'
import { factsOf, GgufError, readGgufHeader, templateFacts, type GgufHeader, type ReadRange } from './gguf'
import { createHuggingFace, type HuggingFaceDeps } from './hugging-face'
import { findSidecar, hasSidecarFile, quantBits, REPO_ID, repoModels, repoSidecars, type RepoFile, type RepoModel } from './repo-files'
import { TESTED_MODELS, type TestedModel } from './tested-models'

export interface CatalogContext {
  hardware: LocalHardware
  /** Ids of the models on disk, to mark the files that are installed. */
  installed: string[]
  /** Requests a model runs at the same time. */
  parallel: number
  /** The installed engine, e.g. `b13663`. A build newer than the pinned one can run architectures ADF does not know. */
  engineVersion?: string
}

export interface Catalog {
  tested(ctx: CatalogContext): Promise<CatalogPage>
  search(args: LocalModelsArgs<'catalog.search'>, ctx: CatalogContext): Promise<CatalogPage>
  detail(repo: string, ctx: CatalogContext): Promise<CatalogDetail>
  /** Facts of a Hugging Face model (`owner/name` or `owner/name:quant`) or of a GGUF file on disk (an absolute path). */
  facts(repoOrPath: string): Promise<MemoryFacts>
}

const PAGE_SIZE = 50
/** Search reads more pages while the filters leave fewer entries than this. */
const MIN_ENTRIES = 15
const MAX_PAGES = 3
const MAX_QUERY = 200
/** A model is recommended when it fits with this context. */
const RECOMMENDED_CONTEXT = 32768
const HEADER_READS_AT_ONCE = 6

const SORT_KEYS: Record<CatalogSort, string> = { trending: 'trendingScore', downloads: 'downloads', recent: 'lastModified' }
const EXPAND = ['gguf', 'downloads', 'likes', 'lastModified', 'gated', 'pipeline_tag', 'siblings', 'cardData']
  .map((field) => `expand[]=${field}`).join('&')
/** Other kinds are for images, speech, embeddings and so on. */
const CHAT_PIPELINES = new Set([undefined, 'text-generation', 'image-text-to-text', 'any-to-any', 'audio-text-to-text'])
/** Architectures with a lookup table that the engine can leave on disk. */
const TABLE_ARCHITECTURES = new Set(['qwen4exp', 'deepseek41', 'hy_v4_flash'])

/** The parts of a Hugging Face model that are used. */
interface HubModel {
  id: string
  pipeline_tag?: string
  downloads?: number
  likes?: number
  lastModified?: string
  gated?: boolean | string
  siblings?: { rfilename: string }[]
  gguf?: { architecture?: string; context_length?: number; total?: number; chat_template?: string }
  cardData?: { license?: string | string[]; license_name?: string }
}

export function createCatalog(deps: HuggingFaceDeps): Catalog {
  const hub = createHuggingFace(deps)

  async function repository(repo: string): Promise<{ model: HubModel; files: RepoFile[]; models: RepoModel[] }> {
    if (!REPO_ID.test(repo)) throw new LocalModelsError('bad_request', 'A repository is written as owner/name.')
    const [info, tree] = await Promise.all([
      hub.json(`/api/models/${repo}?${EXPAND}`),
      // The first page only, as the engine reads it.
      hub.json(`/api/models/${repo}/tree/main?recursive=true`),
    ])
    const files = (Array.isArray(tree.body) ? tree.body : [])
      .filter((file) => file?.type === 'file' && typeof file.path === 'string' && Number.isSafeInteger(file.size))
      .map((file): RepoFile => ({ path: file.path, size: file.size }))
    return { model: info.body as HubModel, files, models: repoModels(files) }
  }

  /** The header of the model's first shard gives the facts. Hugging Face gives the chat template, which comes after the vocabulary. */
  async function repoFacts(model: HubModel, files: RepoModel | undefined): Promise<MemoryFacts> {
    const known = hubFacts(model)
    if (!files) return known
    try {
      const header = await hub.cached(`header ${model.id} ${files.primary.path}`,
        () => readGgufHeader(hub.file(model.id, files.primary.path), { stopAtTokenizer: true }))
      return { ...known, ...factsOf(header) }
    } catch (error) {
      if (!isUnreadable(error)) throw error
      return known
    }
  }

  /** Bytes of the lookup table the engine leaves on disk. The first file comes last: it has megabytes of vocabulary before its tensors. */
  async function onDiskBytes(repo: string, facts: MemoryFacts, model: RepoModel, withFirst: boolean): Promise<number> {
    if (!facts.architecture || !TABLE_ARCHITECTURES.has(facts.architecture)) return 0
    for (const shard of [...model.files.slice(1), ...(withFirst ? [model.primary] : [])]) {
      try {
        const header = await hub.cached(`tensors ${repo} ${shard.path}`, () => readGgufHeader(hub.file(repo, shard.path)))
        if (header.onDiskBytes > 0) return header.onDiskBytes
      } catch (error) {
        if (!isUnreadable(error)) throw error
      }
    }
    return 0
  }

  async function detail(repo: string, ctx: CatalogContext): Promise<CatalogDetail> {
    const { model, files, models } = await repository(repo)
    const facts = await repoFacts(model, models[0])
    const installed = new Set(ctx.installed.map((id) => id.toLowerCase()))
    const context = Math.min(RECOMMENDED_CONTEXT, facts.contextLength ?? RECOMMENDED_CONTEXT)

    // One first file is read at most, that of the smallest model: the larger ones have at least as much on disk.
    const smallest = [...models].sort((a, b) => total(a.files) - total(b.files))[0]
    const leastOnDisk = smallest ? await onDiskBytes(repo, facts, smallest, true) : 0

    const list = await mapLimited(models, HEADER_READS_AT_ONCE, async (entry): Promise<CatalogFile> => {
      const sizeBytes = total(entry.files)
      const id = `${repo}:${entry.quant}`
      return {
        model: id,
        quant: entry.quant,
        sizeBytes,
        files: entry.files.length,
        fit: estimateFit({
          facts: { ...facts, onDiskBytes: await onDiskBytes(repo, facts, entry, false) || leastOnDisk },
          sizeBytes,
          sidecarBytes: sidecarBytes(files, entry),
          context,
          kvCache: 'f16',
          parallel: ctx.parallel,
          hardware: ctx.hardware,
        }),
        recommended: false,
        installed: installed.has(id.toLowerCase()),
      }
    })
    list.sort((a, b) => b.sizeBytes - a.sizeBytes)

    const tested = TESTED_MODELS.find((entry) => entry.repo === repo)
    const recommended = recommend(list, ctx.hardware, tested)
    if (recommended) recommended.recommended = true
    const best = recommended ?? list.at(-1)
    return {
      ...entryOf(model, facts),
      ...(tested ? { description: tested.description, recommendedModel: recommended?.model } : {}),
      ...(best ? { fit: best.fit, sizeBytes: best.sizeBytes } : {}),
      vision: files.length > 0 ? repoSidecars(files, models).includes('mmproj') : false,
      files: list,
      sidecars: repoSidecars(files, models),
      licence: licenceOf(model),
      url: `https://huggingface.co/${repo}`,
    }
  }

  return {
    detail,

    async tested(ctx) {
      const results = await Promise.allSettled(TESTED_MODELS.map((entry) => detail(entry.repo, ctx)))
      const entries = results.flatMap((result): CatalogEntry[] => {
        if (result.status === 'rejected') return []
        const { files: _files, sidecars: _sidecars, licence: _licence, url: _url, ...entry } = result.value
        return [entry]
      })
      // One missing repository is left out; without any, the reason is the answer.
      const failed = results.find((result) => result.status === 'rejected')
      if (entries.length === 0 && failed) throw failed.reason
      // What fits this machine first, the largest at the top, then the others from the smallest.
      const size = (entry: CatalogEntry): number => entry.sizeBytes ?? 0
      entries.sort((a, b) => Number(!a.recommendedModel) - Number(!b.recommendedModel)
        || (a.recommendedModel ? size(b) - size(a) : size(a) - size(b)))
      return { entries }
    },

    async search({ query, sort = 'trending', cursor }, { engineVersion }) {
      const newer = engineVersion !== undefined && engineBuild(engineVersion) > engineBuild(PINNED_ENGINE_VERSION)
      const text = repoFromUrl(query?.trim() ?? '')
      if (text.length > MAX_QUERY) throw new LocalModelsError('bad_request', 'The search text is too long.')
      if (!(sort in SORT_KEYS)) throw new LocalModelsError('bad_request', 'Sort by trending, downloads or recent.')
      const path = `/api/models?filter=gguf&limit=${PAGE_SIZE}&sort=${SORT_KEYS[sort]}&${EXPAND}${text ? `&search=${encodeURIComponent(text)}` : ''}`
      const entries: CatalogEntry[] = []
      let next = cursor
      for (let page = 0; page < MAX_PAGES && entries.length < MIN_ENTRIES; page++) {
        const { body, next: after } = await hub.json(next ? `${path}&cursor=${encodeURIComponent(next)}` : path)
        if (!Array.isArray(body)) throw new LocalModelsError('network', 'Hugging Face sent an answer that could not be read. Try again later.')
        entries.push(...(body as HubModel[]).filter((model) => isChatModel(model, newer)).map((model) => entryOf(model, hubFacts(model))))
        next = after
        if (!next) break
      }
      return { entries, ...(next ? { cursor: next } : {}) }
    },

    async facts(repoOrPath) {
      if (isAbsolute(repoOrPath)) return localFacts(repoOrPath)
      const [repo, quant] = repoOrPath.split(':')
      const { model, models } = await repository(repo)
      const files = quant ? models.find((entry) => entry.quant === quant.toUpperCase()) : models[0]
      if (!files) throw new LocalModelsError('model_not_found', `${repoOrPath} has no model file the engine can use.`)
      const facts = await repoFacts(model, files)
      const onDisk = await onDiskBytes(repo, facts, files, true)
      return onDisk > 0 ? { ...facts, onDiskBytes: onDisk } : facts
    },
  }
}

/** Facts of a file on disk, with those of its other shards. */
async function localFacts(path: string): Promise<MemoryFacts> {
  const split = /^(.*-)00001(-of-(\d{5})\.gguf)$/.exec(path)
  const others: GgufHeader[] = []
  try {
    const header = await readLocalHeader(path)
    for (let shard = 2; split && shard <= Number(split[3]); shard++) {
      others.push(await readLocalHeader(split[1] + String(shard).padStart(5, '0') + split[2]))
    }
    return factsOf(header, others)
  } catch (error) {
    if (error instanceof GgufError) throw new LocalModelsError('model_not_found', `The model file cannot be read. ${error.message}`)
    throw new LocalModelsError('model_not_found', 'The model file cannot be opened.')
  }
}

async function readLocalHeader(path: string): Promise<GgufHeader> {
  const handle = await open(path, 'r')
  const read: ReadRange = async (offset, length) => {
    const buffer = new Uint8Array(length)
    const { bytesRead } = await handle.read(buffer, 0, length, offset)
    return buffer.subarray(0, bytesRead)
  }
  try {
    return await readGgufHeader(read)
  } finally {
    await handle.close()
  }
}

/** The best quant that fits: the largest up to 8 bits, since more bits cost memory and speed and add nothing. */
function recommend(files: CatalogFile[], hardware: LocalHardware, tested?: TestedModel): CatalogFile | undefined {
  // On the fast device in full. Without a GPU that is the CPU, and nothing is better than `slow`.
  const fits = ({ fit }: CatalogFile): boolean => fit.verdict === 'fits' || (hardware.backend === 'cpu' && fit.verdict === 'slow')
  if (tested) {
    for (const quant of tested.quants) {
      const file = files.find((entry) => entry.quant === quant)
      if (file && fits(file)) return file
    }
    return undefined
  }
  return files.find((file) => fits(file) && /^(I?Q|NVFP|MXFP)\d/.test(file.quant) && quantBits(file.quant) >= 3 && quantBits(file.quant) <= 8)
}

function entryOf(model: HubModel, facts: GgufFacts): CatalogEntry {
  const [owner, name] = model.id.split('/')
  return {
    repo: model.id,
    name: name.replace(/[-_.]gguf$/i, ''),
    owner,
    tested: TESTED_MODELS.some((entry) => entry.repo === model.id),
    facts,
    vision: model.siblings?.some((file) => file.rfilename.includes('mmproj') && file.rfilename.endsWith('.gguf')) ?? false,
    downloads: model.downloads,
    likes: model.likes,
    updatedAt: model.lastModified,
    gated: Boolean(model.gated),
  }
}

/** What Hugging Face says about the GGUF files. It reads one file, which can be a sidecar. */
function hubFacts({ gguf }: HubModel): MemoryFacts {
  if (!gguf?.architecture || SIDECAR_ARCHITECTURES.has(gguf.architecture)) return {}
  return {
    architecture: gguf.architecture,
    // Without a context length it read a part of the model, and the total is of that part.
    ...(gguf.context_length ? { contextLength: gguf.context_length, parameterCount: gguf.total } : {}),
    ...templateFacts(gguf.chat_template),
  }
}

/** Search leaves out what the engine cannot run or agents cannot talk to. `newerEngine`: it may run architectures not listed here. */
function isChatModel(model: HubModel, newerEngine: boolean): boolean {
  if (!REPO_ID.test(model.id) || !CHAT_PIPELINES.has(model.pipeline_tag)) return false
  const files = (model.siblings ?? []).map((file): RepoFile => ({ path: file.rfilename, size: 0 }))
  if (repoModels(files).length === 0) return false
  const architecture = model.gguf?.architecture
  // Hugging Face could not tell: the files say no more.
  if (!architecture) return model.pipeline_tag !== undefined
  if (SIDECAR_ARCHITECTURES.has(architecture)) return hasSidecarFile(files)
  // For an unlisted one the repository itself must say that it is a chat model.
  return CHAT_ARCHITECTURES.has(architecture) || (newerEngine && model.pipeline_tag !== undefined && !OTHER_ARCHITECTURES.has(architecture))
}

function sidecarBytes(files: RepoFile[], model: RepoModel): number {
  const draft = DRAFT_KINDS.map((kind) => findSidecar(files, model, kind)).find(Boolean)
  return (findSidecar(files, model, 'mmproj')?.size ?? 0) + (draft?.size ?? 0)
}

function licenceOf({ cardData }: HubModel): string | undefined {
  const licence = Array.isArray(cardData?.license) ? cardData.license[0] : cardData?.license
  return licence === 'other' ? cardData?.license_name ?? licence : licence
}

/** Accepts a pasted address of a repository in place of a search text. */
function repoFromUrl(text: string): string {
  return /^https:\/\/huggingface\.co\/([^/?#]+\/[^/?#]+)/.exec(text)?.[1] ?? text
}

/** A file that cannot be read leaves its facts out: a gated repository, or a broken header. */
function isUnreadable(error: unknown): boolean {
  return error instanceof GgufError || (error instanceof LocalModelsError && error.code !== 'network')
}

function total(files: RepoFile[]): number {
  return files.reduce((sum, file) => sum + file.size, 0)
}

async function mapLimited<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await run(items[index])
    }
  }))
  return results
}
