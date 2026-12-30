/**
 * GGUF files in the owner's other model folders (LM Studio's, for example).
 * They are read where they are and never written to.
 */
import { createHash } from 'node:crypto'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import type { SidecarKind } from '../../shared/types/local-models.types'
import { DRAFT_KINDS, parseGgufName } from './cached-models'

/** `publisher/repo/snapshots/<commit>/folder/file` is five folders deep. */
const MAX_DEPTH = 6
const MAX_ENTRIES = 20_000

export interface FolderModel {
  /** The path under the folder without `.gguf`, with `/`. */
  id: string
  name: string
  path: string
  /** `<publisher>/<repo>`, from the two folders above the file. */
  repo?: string
  quant?: string
  sizeBytes: number
  mmproj?: string
  draft?: { kind: SidecarKind; path: string }
  sidecarBytes: number
  /** Why it cannot be loaded. */
  error?: string
}

/** As the engine reads a models folder: a draft head starts with its kind, so `Name-mtp-Q4_K_M.gguf` is a model. */
function sidecarKind(file: string): SidecarKind | null {
  if (file.includes('mmproj')) return 'mmproj'
  return DRAFT_KINDS.find((kind) => file.startsWith(`${kind}-`)) ?? null
}

interface GgufFile { path: string; name: string; size: number }

function isInside(root: string, path: string): boolean {
  const from = relative(root, path)
  return from !== '..' && !from.startsWith(`..${sep}`) && !isAbsolute(from)
}

/** Every folder with GGUF files under `root`, with the files. Links that lead out of `root` are left out. */
async function collect(root: string): Promise<Map<string, GgufFile[]>> {
  const found = new Map<string, GgufFile[]>()
  const base = await realpath(root).catch(() => null)
  if (!base) return found
  const seen = new Set<string>()
  let entries = 0
  const walk = async (dir: string, depth: number): Promise<void> => {
    const real = await realpath(dir).catch(() => null)
    if (!real || seen.has(real) || !isInside(base, real)) return
    seen.add(real)
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (++entries > MAX_ENTRIES) return
      const path = join(dir, entry.name)
      if (entry.isDirectory() || (entry.isSymbolicLink() && !entry.name.endsWith('.gguf'))) {
        if (depth < MAX_DEPTH && !entry.name.startsWith('.')) await walk(path, depth + 1)
        continue
      }
      // macOS keeps a file's attributes in "._name" next to it on some drives.
      if (!entry.name.endsWith('.gguf') || entry.name.startsWith('.')) continue
      if (entry.isSymbolicLink() && !isInside(base, await realpath(path).catch(() => sep))) continue
      const info = await stat(path).catch(() => null)
      if (info?.isFile()) found.set(dir, [...found.get(dir) ?? [], { path, name: entry.name, size: info.size }])
    }
  }
  await walk(root, 0)
  return found
}

/** Text the engine's preset file can hold: `;` and `#` start a comment there, `]` ends a section name. */
export function fitsPreset(text: string): boolean {
  return !/[;#\u0000-\u001f\u007f]/.test(text) && text === text.trim()
}

function modelsOf(root: string, dir: string, files: GgufFile[]): FolderModel[] {
  const sorted = [...files].sort((a, b) => a.name.localeCompare(b.name))
  const primaries = sorted.filter((file) => !sidecarKind(file.name) && !file.name.includes('imatrix') && parseGgufName(file.name)?.shard === 1)
  const folders = relative(root, dir).split(sep).filter(Boolean)
  return primaries.map((file) => {
    const name = parseGgufName(file.name)!
    const shards = sorted.filter((other) => {
      const n = parseGgufName(other.name)
      return !sidecarKind(other.name) && n?.stem === name.stem && n.shards === name.shards
    })
    // In a folder of its own a model owns every sidecar; among other models a sidecar must carry its name.
    const base = name.quant ? name.stem.slice(0, -name.quant.length - 1) : name.stem
    const own = (sidecar: GgufFile): boolean => folders.length > 0 || primaries.length === 1 || sidecar.name.toLowerCase().includes(base.toLowerCase())
    const sidecar = (kind: SidecarKind): GgufFile | undefined => {
      const all = sorted.filter((other) => sidecarKind(other.name) === kind && own(other))
      return all.find((other) => /f16/i.test(other.name)) ?? all[0]
    }
    const mmproj = sidecar('mmproj')
    const kind = DRAFT_KINDS.find((k) => sidecar(k))
    const draft = kind && sidecar(kind)
    const used = [file, mmproj, draft].filter((f): f is GgufFile => f !== undefined)
    const error = shards.length < name.shards
      ? `${shards.length} of ${name.shards} files are present. Copy the others next to it.`
      : used.every((f) => fitsPreset(f.path)) ? undefined : 'The path has a character the engine cannot read (; or #). Rename the folder or the file.'
    return {
      id: [...folders, name.stem].join('/').replace(/[[\]:;#\u0000-\u001f\u007f]/g, '_').trim(),
      name: basename(name.stem),
      path: file.path,
      ...(folders.length >= 2 && { repo: folders.slice(0, 2).join('/') }),
      ...(name.quant && { quant: name.quant }),
      sizeBytes: shards.reduce((sum, shard) => sum + shard.size, 0),
      ...(mmproj && { mmproj: mmproj.path }),
      ...(kind && draft && { draft: { kind, path: draft.path } }),
      sidecarBytes: (mmproj?.size ?? 0) + (draft?.size ?? 0),
      ...(error && { error }),
    }
  })
}

/** Every model in `folders`. Ids stay the same between scans; the second of two equal ones gets its folder's hash. */
export async function scanFolders(folders: string[]): Promise<FolderModel[]> {
  const models = new Map<string, FolderModel>()
  for (const root of folders) {
    for (const [dir, files] of [...await collect(root)].sort(([a], [b]) => a.localeCompare(b))) {
      for (const model of modelsOf(root, dir, files)) {
        const id = models.has(model.id) ? `${model.id}@${createHash('sha256').update(root).digest('hex').slice(0, 6)}` : model.id
        if (!models.has(id)) models.set(id, { ...model, id })
      }
    }
  }
  return [...models.values()].sort((a, b) => a.id.localeCompare(b.id))
}

/**
 * LM Studio's model folders. Its home is the folder named in
 * `~/.lmstudio-home-pointer`, else `~/.cache/lm-studio` (older) or
 * `~/.lmstudio`; `downloadsFolder` in its settings.json replaces `<home>/models`
 * (lmstudio-ai/lmstudio-js findLMStudioHome, lmstudio-ai/lms importCmd).
 */
async function lmStudioFolders(home: string): Promise<string[]> {
  const pointer = (await readFile(join(home, '.lmstudio-home-pointer'), 'utf-8').catch(() => '')).trim()
  const homes = [...new Set([...(isAbsolute(pointer) ? [pointer] : []), join(home, '.lmstudio'), join(home, '.cache', 'lm-studio')])]
  const folders: string[] = []
  for (const dir of homes) {
    try {
      const settings = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf-8')) as { downloadsFolder?: unknown }
      if (typeof settings.downloadsFolder === 'string' && isAbsolute(settings.downloadsFolder)) folders.push(settings.downloadsFolder)
    } catch { /* no settings file: the default folder */ }
    folders.push(join(dir, 'models'))
  }
  return folders
}

/** Model folders of other apps on this machine that hold models and are not in `known`. */
export async function findModelFolders(home: string, known: string[]): Promise<{ path: string; app: string; models: number }[]> {
  const real = (path: string): Promise<string> => realpath(path).catch(() => path)
  const seen = new Set(await Promise.all(known.map(real)))
  const found: { path: string; app: string; models: number }[] = []
  for (const path of await lmStudioFolders(home)) {
    const resolved = await real(path)
    if (seen.has(resolved)) continue
    seen.add(resolved)
    const models = (await scanFolders([path])).length
    if (models > 0) found.push({ path, app: 'LM Studio', models })
  }
  return found
}
