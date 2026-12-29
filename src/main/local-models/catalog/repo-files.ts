/**
 * Which files of a Hugging Face repository a model id means. Follows
 * llama.cpp b13663 (common/download.cpp), so that every id the catalog offers
 * resolves in the engine to the file the catalog shows.
 */
import type { SidecarKind } from '../../../shared/types/local-models.types'
import { parseGgufName, sidecarKind } from '../cached-models'

export interface RepoFile {
  path: string
  size: number
}

export interface RepoModel {
  /** The tag of the id, in capitals as the engine lists it after the download. */
  quant: string
  /** The first shard. */
  primary: RepoFile
  /** All shards, in order. */
  files: RepoFile[]
}

/** A repository id the engine accepts. */
export const REPO_ID = /^(?=.{3,256}$)[A-Za-z0-9_]+(?:[.-][A-Za-z0-9_]+)*\/[A-Za-z0-9_]+(?:[.-][A-Za-z0-9_]+)*$/

const SIDECAR_KEYWORDS: Record<SidecarKind, string> = {
  mmproj: 'mmproj', mtp: 'mtp-', dflash: 'dflash-', eagle3: 'eagle3-', dspark: 'dspark-',
}
const SIDECAR_KINDS = Object.keys(SIDECAR_KEYWORDS) as SidecarKind[]

function isModelFile(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1)
  return name.endsWith('.gguf') && !name.includes('imatrix') && !sidecarKind(name)
}

/** A draft head that is not named as the engine expects, so that it lists it as a model: `Name-DFlash2-Q8_0.gguf`. */
const STRAY_DRAFT = /[-_.](dflash|eagle|dspark)-?\d*[-_.]/i

/** The file the engine takes for `<repo>:<quant>`: the first match in the order of the repository's list. */
function resolveQuant(files: RepoFile[], quant: string): RepoFile | undefined {
  const pattern = new RegExp(`(^|[-./])${quant}[.-]`, 'i')
  return files.find((file) => isModelFile(file.path) && pattern.test(file.path) && parseGgufName(file.path)?.shard === 1)
}

/**
 * The models of a repository, one for each quant. Left out: a quant the engine
 * resolves to a file with another tag (it would be listed under another id),
 * one that is a draft head, and one with shards missing from the repository.
 */
export function repoModels(files: RepoFile[]): RepoModel[] {
  // The engine reads a preset file instead of the models.
  if (files.some((file) => file.path === 'preset.ini')) return []
  const models: RepoModel[] = []
  const quants = new Set(files.filter((file) => isModelFile(file.path)).map((file) => parseGgufName(file.path)?.quant))
  for (const quant of quants) {
    const primary = quant && resolveQuant(files, quant)
    const name = primary && parseGgufName(primary.path)
    if (!name || name.quant !== quant || STRAY_DRAFT.test(primary.path)) continue
    const shards = files
      .map((file) => ({ file, name: parseGgufName(file.path) }))
      .filter((other) => other.name?.stem === name.stem && other.name.shards === name.shards)
      .sort((a, b) => a.name!.shard - b.name!.shard)
      .map((other) => other.file)
    if (shards.length !== name.shards) continue
    models.push({ quant, primary, files: shards })
  }
  return models
}

/** Bits of a quant: `Q4_K_M` 4, `BF16` 16, `NVFP4` 4; 0 when the name has none. */
export function quantBits(quant: string): number {
  return Number(/[0-9]+/.exec(quant)?.[0] ?? 0)
}

/** The sidecar the engine loads with a model: in the model's folder or one above, the nearest first, then the closest quant. */
export function findSidecar(files: RepoFile[], model: RepoModel, kind: SidecarKind): RepoFile | undefined {
  const modelFolders = model.primary.path.split('/').slice(0, -1)
  let best: { file: RepoFile; depth: number; exact: boolean; difference: number } | undefined
  for (const file of files) {
    if (!file.path.endsWith('.gguf') || !file.path.includes(SIDECAR_KEYWORDS[kind])) continue
    const folders = file.path.split('/').slice(0, -1)
    if (folders.some((folder, i) => folder !== modelFolders[i])) continue
    const depth = folders.length
    // The engine pairs a draft head with the tag's exact name first, a projector with the bits only.
    const exact = kind !== 'mmproj' && file.path.toUpperCase().includes(`-${model.quant}.`)
    const difference = Math.abs(quantBits(parseGgufName(file.path)?.quant ?? '') - quantBits(model.quant))
    if (!best || depth > best.depth || (depth === best.depth && ((exact && !best.exact) || (exact === best.exact && difference < best.difference)))) {
      best = { file, depth, exact, difference }
    }
  }
  return best?.file
}

/** The kinds of sidecar the engine finds for at least one model of the repository. */
export function repoSidecars(files: RepoFile[], models: RepoModel[]): SidecarKind[] {
  return SIDECAR_KINDS.filter((kind) => models.some((model) => findSidecar(files, model, kind)))
}

export function hasSidecarFile(files: { path: string }[]): boolean {
  return files.some((file) => file.path.endsWith('.gguf') && !isModelFile(file.path) && !file.path.includes('imatrix'))
}
