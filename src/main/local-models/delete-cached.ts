/**
 * Deletes a downloaded model without the engine, for when it does not run. The
 * same files go as with the engine (common_download_remove): the snapshot
 * entries of the quant, then the blobs that no entry names any more. What
 * another quant of the repository uses stays, and nothing outside the models
 * folder is touched.
 */
import { lstat, readdir, readFile, readlink, realpath, rm } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { replaceFileStrictAsync } from '../utils/atomic-json'
import { parseGgufName, sidecarKind } from './cached-models'
import { LocalModelsError } from './contract'
import { staysInside } from './engine-install'

const PARTIAL = /\.downloadInProgress$/

interface UnfinishedList { downloads?: { model?: unknown; partials?: { path?: unknown }[] }[] }

interface Entry { path: string; blob?: string }

const inside = (folder: string, path: string): boolean => path !== folder && staysInside(relative(folder, path))

/** Every file below `folder`; links are not followed. */
async function filesBelow(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true }).catch(() => [])
  return entries.filter((entry) => !entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name))
}

/** The snapshot entries of all revisions, with the blob each one links to. */
async function snapshotEntries(repoFolder: string): Promise<Entry[]> {
  return Promise.all((await filesBelow(join(repoFolder, 'snapshots'))).map(async (path) => {
    const target = await readlink(path).catch(() => null)
    return target === null ? { path } : { path, blob: resolve(dirname(path), target) }
  }))
}

export async function deleteCachedModel(modelsDir: string, id: string): Promise<void> {
  const root = await realpath(modelsDir)
  const colon = id.lastIndexOf(':')
  const [repo, quant] = [id.slice(0, colon), id.slice(colon + 1).toUpperCase()]
  const folder = `models--${repo.replaceAll('/', '--')}`
  const repoFolder = join(root, folder)
  if (basename(repoFolder) !== folder || (await lstat(repoFolder).catch(() => null))?.isSymbolicLink()) {
    throw new LocalModelsError('not_deletable', `The files of ${id} are not in the models folder ${modelsDir}. Delete them yourself.`)
  }

  const listPath = join(root, 'unfinished-downloads.json')
  const list = await readFile(listPath, 'utf-8').then((text) => JSON.parse(text) as UnfinishedList).catch((): UnfinishedList => ({}))
  const downloads = Array.isArray(list.downloads) ? list.downloads : []
  const others = downloads.filter((download) => download.model !== id)
  // Written with the folder as it was given: a link in it must not make one file look like two.
  const partialsOf = (of: typeof downloads): Promise<string[]> => Promise.all(of.flatMap((download) => download.partials ?? [])
    .flatMap(({ path }) => (typeof path === 'string' ? [resolve(path)] : []))
    .map(async (path) => join(await realpath(dirname(path)).catch(() => dirname(path)), basename(path))))

  const entries = await snapshotEntries(repoFolder)
  const isModel = ({ path }: Entry): boolean => parseGgufName(basename(path)) !== null && !sidecarKind(basename(path))
  const hasQuant = ({ path }: Entry): boolean => parseGgufName(basename(path))?.quant === quant
  // Projectors and draft heads belong to every quant of the repository.
  const shared = entries.some((entry) => isModel(entry) && !hasQuant(entry)) || others.some(({ model }) => typeof model === 'string' && model.startsWith(`${repo}:`))
  const leaving = entries.filter((entry) => (isModel(entry) ? hasQuant(entry) : !shared && sidecarKind(basename(entry.path)) !== null))
  for (const { path } of leaving) if (inside(repoFolder, await realpath(dirname(path)))) await rm(path, { force: true })

  const kept = new Set((await snapshotEntries(repoFolder)).map(({ blob }) => blob))
  const wanted = new Set(await partialsOf(others))
  const partials = await partialsOf(downloads.filter((download) => !others.includes(download)))
  // A part that is done is a blob already, without the suffix.
  const blobs = [...leaving.flatMap(({ blob }) => blob ?? []), ...partials, ...partials.map((path) => path.replace(PARTIAL, ''))]
  for (const blob of new Set(blobs)) {
    if (kept.has(blob) || wanted.has(blob) || wanted.has(`${blob}.downloadInProgress`)) continue
    const real = await realpath(blob).catch(() => null)
    if (real !== null && inside(repoFolder, real)) await rm(real, { force: true })
  }
  if (others.length < downloads.length) await replaceFileStrictAsync(listPath, JSON.stringify({ ...list, downloads: others }))

  const left = [...await filesBelow(join(repoFolder, 'snapshots')), ...await filesBelow(join(repoFolder, 'blobs'))]
  if (left.length === 0) await rm(repoFolder, { recursive: true, force: true })
}
