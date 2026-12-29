/**
 * Downloads a llama.cpp release and puts it in `<root>/<version>/`.
 *
 * `<root>/current.json` names the version in use, and the one before it until
 * the new one has loaded a model: the caller removes the old folder then
 * (recordLoaded) or goes back to it (revertEngine).
 */
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import type { TransferProgress } from '../../shared/types/local-models.types'
import { windowsTool } from '../utils/windows-tool'
import { LocalModelsError } from './contract'
import { engineAssetName, engineAssetUrl, engineBuild, type EngineAsset } from './engine-manifest'

/** Runs a program to its end. Never rejects: a program that does not start has code null. */
export type RunCommand = (file: string, args: string[], opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal }) =>
  Promise<{ code: number | null; stdout: string; stderr: string }>

const RELEASES_API = 'https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=30'
const EXTRACT_TIMEOUT_MS = 5 * 60_000
/** macOS checks a new program on its first start, which can take a while. */
const VERSION_TIMEOUT_MS = 60_000

export interface CurrentEngine {
  version: string
  /** The version to go back to, until `version` has loaded a model. */
  previous?: string
  /** Models that loaded, on `previous` while there is one: the id, and the settings it loaded with. */
  loaded?: Record<string, string>
}

export function engineExecutable(root: string, version: string, platform: string): string {
  return join(root, version, platform === 'win32' ? 'llama-server.exe' : 'llama-server')
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false)
}

export async function readCurrentEngine(root: string, platform: string): Promise<CurrentEngine | null> {
  try {
    const current = JSON.parse(await readFile(join(root, 'current.json'), 'utf-8')) as CurrentEngine
    if (Number.isNaN(engineBuild(current.version)) || !await exists(engineExecutable(root, current.version, platform))) return null
    const previous = current.previous && !Number.isNaN(engineBuild(current.previous)) && await exists(engineExecutable(root, current.previous, platform))
      ? current.previous
      : undefined
    return { version: current.version, ...(previous && { previous }), ...(current.loaded && typeof current.loaded === 'object' && { loaded: current.loaded }) }
  } catch {
    return null
  }
}

async function writeCurrentEngine(root: string, current: CurrentEngine): Promise<void> {
  const path = join(root, 'current.json')
  await writeFile(`${path}.tmp`, JSON.stringify(current))
  await renameRetry(`${path}.tmp`, path)
}

/** Windows: a virus scanner can hold a new file for a moment. */
async function renameRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await rename(from, to)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (attempt >= 20 || !(code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) throw err
      await new Promise((r) => setTimeout(r, 250))
    }
  }
}

/** Records that `model` loaded on `version`. When that is the current one, the one before it is no longer needed. */
export async function recordLoaded(root: string, current: CurrentEngine, version: string, model: string, settings: string): Promise<CurrentEngine> {
  const served = version === current.version && current.previous !== undefined
  const next: CurrentEngine = served
    ? { version, loaded: { [model]: settings } }
    : { ...current, loaded: { ...current.loaded, [model]: settings } }
  await writeCurrentEngine(root, next)
  if (served) await removeOtherEngines(root, next)
  return next
}

/** The current version does not work: use the one before it again. */
export async function revertEngine(root: string, current: CurrentEngine): Promise<CurrentEngine> {
  if (!current.previous) return current
  const back: CurrentEngine = { version: current.previous, ...(current.loaded && { loaded: current.loaded }) }
  await writeCurrentEngine(root, back)
  await removeOtherEngines(root, back)
  return back
}

/** Removes the versions that are not in use and not kept to go back to. No engine but `current` may run. */
export async function removeOtherEngines(root: string, current: CurrentEngine): Promise<void> {
  for (const name of await readdir(root).catch(() => [] as string[])) {
    if (!/^b\d+$/.test(name) || name === current.version || name === current.previous) continue
    await rm(join(root, name), { recursive: true, force: true }).catch(() => {})
  }
}

/** Removes what an install that was cut off left behind. */
export async function removeUnfinishedInstalls(root: string): Promise<void> {
  for (const name of await readdir(root).catch(() => [] as string[])) {
    if (name.startsWith('install-')) await rm(join(root, name), { recursive: true, force: true }).catch(() => {})
  }
}

export interface InstallEngineOptions {
  asset: EngineAsset
  root: string
  platform: string
  fetch: typeof fetch
  run: RunCommand
  signal?: AbortSignal
  onProgress?: (progress: TransferProgress) => void
}

/** Installs `asset` and makes it the current engine. The engine in use stays in place until then, and after a failure. */
export async function installEngine(opts: InstallEngineOptions): Promise<CurrentEngine> {
  const { asset, root, platform, run, signal } = opts
  await mkdir(root, { recursive: true })
  await removeUnfinishedInstalls(root)
  const temp = await mkdtemp(join(root, 'install-'))
  try {
    const archive = join(temp, asset.name)
    await downloadAsset(opts, archive)
    signal?.throwIfAborted()
    const unpacked = join(temp, 'files')
    await mkdir(unpacked)
    await extract(archive, unpacked, platform, run)
    const folder = await engineFolder(unpacked, platform)
    if (platform === 'darwin') {
      // Our own files, checked against the release's sha256. Absent on most: the daemon's downloads are not quarantined.
      await run('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', folder], { timeoutMs: 10_000 })
    }
    await checkVersion(join(folder, platform === 'win32' ? 'llama-server.exe' : 'llama-server'), asset.version, run)
    signal?.throwIfAborted()

    const before = await readCurrentEngine(root, platform)
    const target = join(root, asset.version)
    await rm(target, { recursive: true, force: true })
    await renameRetry(folder, target)
    // The one that worked: the version in use may not have loaded a model yet.
    const working = before?.previous ?? before?.version
    const current: CurrentEngine = {
      version: asset.version,
      ...(working && working !== asset.version && { previous: working }),
      ...(before?.loaded && { loaded: before.loaded }),
    }
    await writeCurrentEngine(root, current)
    return current
  } catch (err) {
    // A program that the abort ended reports a failure of its own.
    signal?.throwIfAborted()
    throw err
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
  }
}

async function downloadAsset(opts: InstallEngineOptions, to: string): Promise<void> {
  const { asset, signal, onProgress } = opts
  let response: Response
  try {
    response = await opts.fetch(asset.url, { signal })
  } catch (err) {
    signal?.throwIfAborted()
    throw new LocalModelsError('network', `The engine could not be downloaded: ${reason(err)}. Check the internet connection and try again.`)
  }
  if (!response.ok || !response.body) {
    throw new LocalModelsError('network', `The engine could not be downloaded: GitHub answered ${response.status}. Try again later.`)
  }
  const hash = createHash('sha256')
  const started = Date.now()
  let done = 0
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, next) {
      hash.update(chunk)
      done += chunk.length
      const seconds = (Date.now() - started) / 1000
      onProgress?.({ doneBytes: done, totalBytes: asset.sizeBytes, ...(seconds > 0.5 && { bytesPerSecond: Math.round(done / seconds) }) })
      // More than the release lists: stop before it fills the disk.
      next(done > asset.sizeBytes ? new Error('the file is larger than the release lists') : null, chunk)
    },
  })
  onProgress?.({ doneBytes: 0, totalBytes: asset.sizeBytes })
  try {
    await pipeline(Readable.fromWeb(response.body as WebReadableStream), meter, createWriteStream(to), { signal })
  } catch (err) {
    signal?.throwIfAborted()
    if ((err as NodeJS.ErrnoException).code === 'ENOSPC') throw new LocalModelsError('not_enough_disk', 'The disk is full. Free some space and install the engine again.')
    throw new LocalModelsError('network', `The engine download stopped: ${reason(err)}. Try again.`)
  }
  if (hash.digest('hex') !== asset.sha256) {
    throw new LocalModelsError('engine_failed', 'The downloaded engine does not match its published checksum, so it was not installed. Try again.')
  }
}

/** True when `path`, inside the target folder, stays inside it. */
export function staysInside(path: string): boolean {
  const name = path.replace(/\\/g, '/')
  return name !== '' && !name.startsWith('/') && !/^[a-zA-Z]:/.test(name) && !name.split('/').includes('..')
}

async function extract(archive: string, to: string, platform: string, run: RunCommand): Promise<void> {
  // Windows ships bsdtar, which also reads zip files. tar keeps the symlinks and executable bits of the macOS and Linux builds.
  const tar = platform === 'win32' ? windowsTool('tar') : platform === 'darwin' ? '/usr/bin/tar' : 'tar'
  const list = await run(tar, ['-tf', archive], { timeoutMs: EXTRACT_TIMEOUT_MS })
  if (list.code !== 0) throw new LocalModelsError('engine_failed', `The engine archive could not be read: ${lastLine(list.stderr) || 'tar did not start'}.`)
  const outside = list.stdout.split(/\r?\n/).find((name) => name !== '' && !staysInside(name))
  if (outside !== undefined) throw new LocalModelsError('engine_failed', 'The engine archive holds a file outside its own folder, so it was not installed.')
  const unpack = await run(tar, ['-xf', archive, '-C', to], { timeoutMs: EXTRACT_TIMEOUT_MS })
  if (unpack.code !== 0) throw new LocalModelsError('engine_failed', `The engine could not be unpacked: ${lastLine(unpack.stderr) || 'tar did not start'}.`)
  await refuseOutsideLinks(to)
}

async function refuseOutsideLinks(root: string): Promise<void> {
  const base = await realpath(root)
  for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
    if (!entry.isSymbolicLink()) continue
    const link = join(entry.parentPath, entry.name)
    const target = await readlink(link)
    const from = relative(base, resolve(dirname(link), target))
    if (isAbsolute(target) || isAbsolute(from) || from === '..' || from.startsWith(`..${sep}`)) {
      throw new LocalModelsError('engine_failed', 'The engine archive holds a link outside its own folder, so it was not installed.')
    }
  }
}

/** The folder with the server: the archive's own one (tar.gz), or the root (zip). */
async function engineFolder(unpacked: string, platform: string): Promise<string> {
  const name = platform === 'win32' ? 'llama-server.exe' : 'llama-server'
  const folders = (await readdir(unpacked, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => join(unpacked, e.name))
  for (const folder of [unpacked, ...folders]) {
    if (await exists(join(folder, name))) return folder
  }
  throw new LocalModelsError('engine_failed', 'The engine archive holds no llama-server, so it was not installed.')
}

async function checkVersion(exe: string, version: string, run: RunCommand): Promise<void> {
  const { code, stdout, stderr } = await run(exe, ['--version'], { timeoutMs: VERSION_TIMEOUT_MS })
  const output = `${stdout}\n${stderr}`
  if (code !== 0) {
    throw new LocalModelsError('engine_failed', `The engine does not run on this machine: ${lastLine(output) || `llama-server --version ended with ${code ?? 'no exit code'}`}.`)
  }
  if (!new RegExp(`\\b${engineBuild(version)}\\b`).test(output)) {
    throw new LocalModelsError('engine_failed', `The engine reports another version than ${version}, so it was not installed.`)
  }
}

interface ReleaseAsset { name?: unknown; size?: unknown; state?: unknown; digest?: unknown }

/** The newest release that has a finished, checksummed asset for this platform; null when there is none. */
export async function findNewestEngine(opts: { fetch: typeof fetch; platform: string; arch: string; signal?: AbortSignal }): Promise<EngineAsset | null> {
  let releases: { tag_name?: unknown; draft?: unknown; assets?: ReleaseAsset[] }[]
  try {
    const response = await opts.fetch(RELEASES_API, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'adf' },
      signal: opts.signal,
    })
    if (!response.ok) throw new Error(response.status === 403 || response.status === 429 ? 'GitHub allows no more checks for now' : `GitHub answered ${response.status}`)
    releases = await response.json() as typeof releases
  } catch (err) {
    throw new LocalModelsError('network', `Engine updates could not be checked: ${reason(err)}. Try again later.`)
  }
  const found: EngineAsset[] = []
  for (const release of Array.isArray(releases) ? releases : []) {
    const version = release.tag_name
    if (release.draft || typeof version !== 'string' || Number.isNaN(engineBuild(version))) continue
    const name = engineAssetName(version, opts.platform, opts.arch)
    // A release lists its assets while they are still being uploaded, one platform after the other.
    const asset = release.assets?.find((a) => a.name === name && a.state === 'uploaded')
    const sha256 = typeof asset?.digest === 'string' ? /^sha256:([0-9a-f]{64})$/.exec(asset.digest)?.[1] : undefined
    if (!name || !asset || !sha256 || typeof asset.size !== 'number') continue
    found.push({ version, name, url: engineAssetUrl(version, name), sizeBytes: asset.size, sha256 })
  }
  return found.sort((a, b) => engineBuild(b.version) - engineBuild(a.version))[0] ?? null
}

export function lastLine(text: string): string {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1)?.replace(/\.$/, '') ?? ''
}

/** What went wrong, for a sentence. fetch hides the reason in `cause`. */
export function reason(err: unknown): string {
  const cause = (err as { cause?: { code?: string; message?: string } })?.cause
  return cause?.code ?? cause?.message ?? (err instanceof Error ? err.message : String(err))
}
