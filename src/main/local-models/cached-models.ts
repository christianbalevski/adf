/**
 * The models on disk in the engine's own cache (`LLAMA_CACHE`), read without the
 * engine: ADF lists them while it is stopped. The layout is Hugging Face's:
 * `models--<owner>--<repo>/refs/main` names a commit and `snapshots/<commit>/`
 * holds its files. Names and tags follow llama.cpp (common/download.cpp).
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { SidecarKind } from '../../shared/types/local-models.types'

export interface GgufName {
  /** The name without shard numbers and extension. */
  stem: string
  /** The quant as the engine names it, e.g. `Q4_K_M`; '' without one. */
  quant: string
  shard: number
  shards: number
}

/** Reads a GGUF file name; null when it is another kind of file. */
export function parseGgufName(file: string): GgufName | null {
  if (!file.endsWith('.gguf')) return null
  let stem = file.slice(0, -'.gguf'.length)
  let shard = 1
  let shards = 1
  const split = /^(.+)-(\d{5})-of-(\d{5})$/i.exec(stem)
  if (split) {
    stem = split[1]
    shard = Number(split[2])
    shards = Number(split[3])
  }
  return { stem, quant: /[-.]([A-Z0-9_]+)$/i.exec(stem)?.[1].toUpperCase() ?? '', shard, shards }
}

/** Draft kinds in the order they are chosen when a model has more than one. */
export const DRAFT_KINDS = ['mtp', 'dspark', 'dflash', 'eagle3'] as const satisfies readonly SidecarKind[]

/** The kind of a file that belongs to a model and is not one itself. */
export function sidecarKind(file: string): SidecarKind | null {
  if (file.includes('mmproj')) return 'mmproj'
  return DRAFT_KINDS.find((kind) => file.includes(`${kind}-`)) ?? null
}

/** `<owner>/<repo>:<quant>` as the engine lists it once downloaded: the quant in upper case, without a prefix such as `UD-`. Null when it is no such id. */
export function canonicalModelId(model: string): string | null {
  const m = /^([A-Za-z0-9_][\w.-]*\/[A-Za-z0-9_][\w.-]*):([\w.-]+)$/.exec(model)
  if (!m) return null
  const [, repo, tag] = m
  return `${repo}:${(/[-.]([A-Z0-9_]+)$/i.exec(tag)?.[1] ?? tag).toUpperCase()}`
}

export interface CachedModel {
  id: string
  repo: string
  quant: string
  path: string
  /** The model's files, without its sidecars. */
  sizeBytes: number
  sidecars: SidecarKind[]
  sidecarBytes: number
}

export async function scanCachedModels(modelsDir: string): Promise<CachedModel[]> {
  const models: CachedModel[] = []
  for (const folder of await readdir(modelsDir).catch(() => [] as string[])) {
    if (!folder.startsWith('models--')) continue
    const repo = folder.slice('models--'.length).replaceAll('--', '/')
    const commit = (await readFile(join(modelsDir, folder, 'refs', 'main'), 'utf-8').catch(() => '')).trim()
    if (!/^[0-9a-f]{40}$/i.test(commit)) continue
    models.push(...await scanSnapshot(repo, join(modelsDir, folder, 'snapshots', commit)))
  }
  return models.sort((a, b) => a.id.localeCompare(b.id))
}

async function scanSnapshot(repo: string, snapshot: string): Promise<CachedModel[]> {
  const files: { path: string; name: string; size: number }[] = []
  for (const path of await readdir(snapshot, { recursive: true }).catch(() => [] as string[])) {
    if (!path.endsWith('.gguf') || basename(path).startsWith('.')) continue
    // A snapshot entry is a link to its blob; one without a blob is not downloaded.
    const info = await stat(join(snapshot, path)).catch(() => null)
    if (info?.isFile()) files.push({ path: join(snapshot, path), name: basename(path), size: info.size })
  }
  const sidecars = files.map((file) => ({ kind: sidecarKind(file.name), size: file.size })).filter((s): s is { kind: SidecarKind; size: number } => s.kind !== null)
  const kinds = [...new Set(sidecars.map((s) => s.kind))]
  const largest = (kind: SidecarKind): number => Math.max(...sidecars.filter((s) => s.kind === kind).map((s) => s.size))
  const models = new Map<string, CachedModel>()
  for (const file of files) {
    const name = parseGgufName(file.name)
    if (!name || name.quant === '' || name.shard !== 1 || sidecarKind(file.name)) continue
    const shards = files.filter((other) => {
      const n = parseGgufName(other.name)
      return n?.stem === name.stem && n.shards === name.shards
    })
    const id = `${repo}:${name.quant}`
    if (shards.length < name.shards || models.has(id)) continue
    models.set(id, {
      id, repo, quant: name.quant, path: file.path,
      sizeBytes: shards.reduce((sum, shard) => sum + shard.size, 0),
      sidecars: kinds,
      sidecarBytes: kinds.reduce((sum, kind) => sum + largest(kind), 0),
    })
  }
  return [...models.values()]
}

export interface UnfinishedDownload {
  id: string
  /** Bytes on disk so far. */
  doneBytes: number
}

/** Downloads that stopped, from the list the engine keeps next to its models. */
export async function readUnfinishedDownloads(modelsDir: string): Promise<UnfinishedDownload[]> {
  try {
    const list = JSON.parse(await readFile(join(modelsDir, 'unfinished-downloads.json'), 'utf-8')) as { downloads?: { model?: unknown; partials?: { path?: unknown }[] }[] }
    const downloads: UnfinishedDownload[] = []
    for (const download of list.downloads ?? []) {
      if (typeof download.model !== 'string') continue
      let doneBytes = 0
      for (const partial of download.partials ?? []) {
        if (typeof partial.path !== 'string') continue
        // A finished file of the download is its blob, without the suffix.
        const info = await stat(partial.path).catch(() => stat((partial.path as string).replace(/\.downloadInProgress$/, '')).catch(() => null))
        doneBytes += info?.size ?? 0
      }
      downloads.push({ id: download.model, doneBytes })
    }
    return downloads
  } catch {
    return []
  }
}
