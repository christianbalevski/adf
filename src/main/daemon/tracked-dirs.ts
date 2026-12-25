/**
 * Tracked agent folders over the daemon API — Studio's TRACKED_DIRS_* IPC
 * without the native dialog. The list lives in settings
 * `trackedDirectories` (string[]), exactly where Studio and the daemon boot
 * read it; tracking never touches the files themselves.
 */

import { existsSync, statSync, type Dirent } from 'node:fs'
import { readdir, realpath, stat as fsStat } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { AdfDatabase } from '../adf/adf-database'
import { AgentReviews } from '../services/agent-review'
import { canonicalizePath, containsPath, isSameOrSubPath } from '../utils/tracked-paths'
import { AGENT_LEASED_CODE } from '../runtime/agent-lease'
import {
  RuntimeLoopError,
  RuntimeReviewRequiredError,
  type RuntimeAutostartFailed,
  type RuntimeAutostartReport,
  type RuntimeAutostartSkipped,
  type RuntimeAutostartStarted,
  type RuntimeService,
} from '../runtime/runtime-service'

export interface TrackedDirsSettings {
  get(key: string): unknown
  set?(key: string, value: unknown): void
}

export interface TrackedDirEntry {
  /** As stored in settings.trackedDirectories. */
  path: string
  exists: boolean
  /** .adf files an autostart scan finds under it (maxDirectoryScanDepth). */
  agentCount: number
  /** Of those, how many are loaded in this daemon now. */
  loadedCount: number
}

export interface TrackedDirsList {
  maxDepth: number
  directories: TrackedDirEntry[]
}

/**
 * Where one .adf in a tracked folder stands, and what the owner can do next:
 * - loaded: running in this daemon
 * - needs_review: never reviewed here; review it (GET /agents/review), accept
 *   (POST /agents/review/accept), then load
 * - not_autostart: reviewed, not set to autostart; load it by hand
 * - stopped: reviewed autostart agent that is not loaded (stopped, or its load failed: `error`)
 * - password_protected: its identity is password-encrypted; autostart skips it
 * - unreadable: not a readable .adf (`error` says why)
 */
export type FolderAgentStatus = 'loaded' | 'needs_review' | 'not_autostart' | 'stopped' | 'password_protected' | 'unreadable'

export interface FolderAgent {
  filePath: string
  /** The agent's name (file name when unreadable). */
  name: string
  agentId?: string
  status: FolderAgentStatus
  autostart: boolean
  reviewed: boolean
  /** Why it is not running, when known: unreadable file, or the load error from this track's autostart pass. */
  error?: string
}

export interface FolderAgentsList {
  /** The tracked folder, as stored. */
  path: string
  agents: FolderAgent[]
}

export interface TrackDirResult {
  entry: TrackedDirEntry
  /** The full tracked list after the change. */
  directories: string[]
  /** Previously tracked subfolders the new folder now covers (Studio: a parent absorbs them). */
  absorbed: string[]
  /** The autostart pass over the new folder (same rules as daemon boot / POST /agents/autostart). */
  autostart: RuntimeAutostartReport
  /** Autostart agents skipped because the owner has not reviewed them yet (POST /agents/review/accept). */
  needsReview: RuntimeAutostartSkipped[]
  /** Every agent in the folder after the autostart pass and where it stands (as GET /tracked-dirs/agents). */
  agents: FolderAgent[]
}

export interface UntrackDirResult {
  removed: string
  directories: string[]
  unloaded: Array<{ agentId: string; filePath: string; name: string }>
}

/** GET /tracked-dirs/agents/all: every tracked folder with its agents (the fleet sidebar's "all agents" list). */
export interface TrackedAgentsList {
  maxDepth: number
  folders: Array<TrackedDirEntry & { agents: FolderAgent[] }>
}

/** Caller-visible failure; `statusCode` is the HTTP status to answer with. */
export class TrackedDirError extends Error {
  constructor(message: string, readonly statusCode: 400 | 404 | 405 | 409, readonly details?: Record<string, unknown>) {
    super(message)
    this.name = 'TrackedDirError'
  }
}

/** settings.trackedDirectories, non-empty strings only. */
export function storedDirs(settings: TrackedDirsSettings): string[] {
  const raw = settings.get('trackedDirectories')
  return Array.isArray(raw) ? raw.filter((d): d is string => typeof d === 'string' && d.length > 0) : []
}

/** settings.maxDirectoryScanDepth (default 5). */
export function maxDepthOf(settings: TrackedDirsSettings): number {
  const raw = settings.get('maxDirectoryScanDepth')
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 5
}

/** Same folder, after canonicalization (case/separators/symlinks/8.3 names). */
function sameDir(a: string, b: string): boolean {
  try { return isSameOrSubPath(a, b) && isSameOrSubPath(b, a) } catch { return false }
}

function isDirectory(p: string): boolean {
  try { return existsSync(p) && statSync(p).isDirectory() } catch { return false }
}

async function isDirectoryAsync(p: string): Promise<boolean> {
  try { return (await fsStat(p)).isDirectory() } catch { return false }
}

function loadedUnder(runtime: RuntimeService, dir: string): Array<{ agentId: string; filePath: string; name: string }> {
  const root = canonicalizePath(dir)
  const out: Array<{ agentId: string; filePath: string; name: string }> = []
  for (const agent of runtime.listAgents()) {
    if (!agent.filePath) continue
    let file: string
    try { file = canonicalizePath(agent.filePath) } catch { continue }
    if (containsPath(root, file)) out.push({ agentId: agent.id, filePath: agent.filePath, name: agent.name })
  }
  return out
}

// --- Peek cache ---------------------------------------------------------------
// Listing a folder's agents peeks each .adf's config (one readonly open). The
// fleet sidebar lists every tracked folder on a poll, so the peek is kept per
// file and reused while the file and its -wal sidecar are unchanged (mtime +
// size): a steady poll opens nothing. Only files that are not loaded here are
// ever peeked by the pollers' callers anyway; a readonly peek never modifies
// the .adf (sidecars it created are reaped by peekReadonly).

type PeekResult = ReturnType<typeof AdfDatabase.peekBootStatusDetailed>
const PEEK_CACHE_MAX = 2000
const peekCache = new Map<string, { stamp: string; result: PeekResult }>()

function statStamp(path: string): string {
  try {
    const st = statSync(path)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return '-'
  }
}

/** `AdfDatabase.peekBootStatusDetailed`, cached by the file's (and its WAL's) mtime + size. */
export function peekBootStatusCached(filePath: string): PeekResult {
  const stamp = `${statStamp(filePath)}|${statStamp(`${filePath}-wal`)}`
  const hit = peekCache.get(filePath)
  if (hit && hit.stamp === stamp) return hit.result
  const result = AdfDatabase.peekBootStatusDetailed(filePath)
  // A failed peek (busy, mid-write) is not cached: keep serving the last good
  // one, like Studio's sidebar, and try again next time.
  if (!result.status) return hit?.result.status && !result.refused ? hit.result : result
  // A peek may create and reap sidecars: stamp after it, so the next poll hits.
  const after = `${statStamp(filePath)}|${statStamp(`${filePath}-wal`)}`
  peekCache.delete(filePath)
  if (peekCache.size >= PEEK_CACHE_MAX) peekCache.delete(peekCache.keys().next().value as string)
  peekCache.set(filePath, { stamp: after, result })
  return result
}

export async function peekBootStatusCachedAsync(filePath: string): Promise<PeekResult> {
  const stamp = async (path: string): Promise<string> => {
    try { const st = await fsStat(path); return `${st.mtimeMs}:${st.size}` } catch { return '-' }
  }
  const stamps = async (): Promise<string> => (await Promise.all([stamp(filePath), stamp(`${filePath}-wal`)])).join('|')
  const before = await stamps()
  const hit = peekCache.get(filePath)
  if (hit && hit.stamp === before) return hit.result
  const result = AdfDatabase.peekBootStatusDetailed(filePath)
  if (!result.status) return hit?.result.status && !result.refused ? hit.result : result
  const after = await stamps()
  // A write during the asynchronous stat must not stamp an older peek as current.
  if (after !== before) return result
  peekCache.delete(filePath)
  if (peekCache.size >= PEEK_CACHE_MAX) peekCache.delete(peekCache.keys().next().value as string)
  peekCache.set(filePath, { stamp: after, result })
  return result
}

/** Why a file without a readable boot status cannot be used. */
export function unusableReason(peek: PeekResult): string {
  if (peek.refused && peek.error) return peek.error
  return peek.error ? `Not a readable .adf: ${peek.error}` : 'Not a readable .adf.'
}

/** Test hook: forget cached peeks. */
export function clearPeekCache(): void {
  peekCache.clear()
}

// --- Last load failures ---------------------------------------------------------
// An autostart pass (daemon boot, POST /agents/autostart, tracking a folder)
// knows why an agent did not load; later listings only see "not loaded".
// Remember the last failure per file so the fleet shows the error until the
// agent loads (or another pass succeeds).

const loadFailures = new Map<string, string>()

function failureKey(filePath: string): string {
  try { return canonicalizePath(filePath) } catch { return filePath }
}

/** Record an autostart report's failures (and clear the ones that started). */
export function noteAutostartReport(report: Pick<RuntimeAutostartReport, 'started' | 'failed'>): void {
  for (const s of report.started) if (s.filePath) loadFailures.delete(failureKey(s.filePath))
  for (const f of report.failed) if (f.filePath) loadFailures.set(failureKey(f.filePath), f.error)
}

/** Forget what is known about a file that was deleted or moved away. */
export function forgetTrackedFile(filePath: string): void {
  loadFailures.delete(failureKey(filePath))
  peekCache.delete(filePath)
}

// --- Single-file autostart (the tracked-dir watcher) ---------------------------

/** The outcome of one autostart decision, in the shape of an autostart report entry. */
export type TrackedFileAutostart =
  | ({ outcome: 'started' } & RuntimeAutostartStarted)
  | ({ outcome: 'skipped' } & RuntimeAutostartSkipped)
  | ({ outcome: 'failed' } & RuntimeAutostartFailed)

/**
 * Autostart one file that appeared in a tracked folder: the gates of the
 * boot scan (RuntimeService.autostartFromDirectories) for a single file, so
 * a new file never starts a sibling the owner stopped. A file another runtime
 * holds the lease for is skipped as `leased_elsewhere` with the holder named,
 * and the sentence is kept for the fleet listing (GET /tracked-dirs/agents).
 */
export async function autostartTrackedFile(
  runtime: Pick<RuntimeService, 'listAgents' | 'loadAgent' | 'startAgent'>,
  settings: TrackedDirsSettings,
  filePath: string,
): Promise<TrackedFileAutostart> {
  const name = basename(filePath, '.adf')
  let key = filePath
  try { key = canonicalizePath(filePath) } catch { /* gone already */ }
  for (const agent of runtime.listAgents()) {
    if (!agent.filePath) continue
    let loaded = agent.filePath
    try { loaded = canonicalizePath(agent.filePath) } catch { /* keep */ }
    if (loaded === key) return { outcome: 'skipped', filePath, name, reason: 'already_loaded', agentId: agent.id }
  }
  const peek = AdfDatabase.peekBootStatusDetailed(filePath)
  const boot = peek.status
  if (!boot || !peek.config) {
    return { outcome: 'failed', filePath, name, error: peek.error ? `Unable to read ADF boot status: ${peek.error}` : 'Unable to read ADF boot status.' }
  }
  if (!boot.autostart) return { outcome: 'skipped', filePath, name, reason: 'not_autostart', agentId: boot.agentId }
  if (boot.hasEncryptedIdentity) return { outcome: 'skipped', filePath, name, reason: 'password_protected', agentId: boot.agentId }
  if (!new AgentReviews(settings).covers(peek.config, filePath)) {
    return { outcome: 'skipped', filePath, name, reason: 'unreviewed', agentId: boot.agentId }
  }
  try {
    const ref = await runtime.loadAgent(filePath, { enforceReviewGate: false })
    const startupTriggered = await runtime.startAgent(ref.id)
    loadFailures.delete(failureKey(filePath))
    return { outcome: 'started', agentId: ref.id, filePath, name: ref.config.name, startupTriggered }
  } catch (err) {
    if (err instanceof RuntimeReviewRequiredError) return { outcome: 'skipped', filePath, name, reason: 'unreviewed', agentId: err.agentId }
    const message = err instanceof Error ? err.message : String(err)
    loadFailures.set(failureKey(filePath), message)
    if (err instanceof RuntimeLoopError && err.code === AGENT_LEASED_CODE) {
      return { outcome: 'skipped', filePath, name, reason: 'leased_elsewhere', agentId: boot.agentId, message }
    }
    return { outcome: 'failed', filePath, name, error: message }
  }
}

// --- Folder tree (Studio's TRACKED_DIRS_SCAN) ------------------------------------

/** One node of a tracked folder tree, in the shape of Studio's TRACKED_DIRS_SCAN. */
export interface TrackedTreeEntry {
  filePath: string
  fileName: string
  /** The file's name on disk (not config.name), as Studio's sidebar shows it. */
  agentName?: string
  /** A rename waiting for the agent to stop (POST /files/rename while it runs). */
  pendingName?: string
  canReceive?: boolean
  sendMode?: string
  autonomous?: boolean
  agentId?: string
  icon?: string
  did?: string
  /** Reviewed on this machine (the sidebar's "Not reviewed" marker); unset without a readable config. */
  reviewed?: boolean
  /** Why the file cannot be used, when it cannot. */
  problem?: string
  isDirectory: boolean
  children?: TrackedTreeEntry[]
}

type MessagingPeek = ReturnType<typeof AdfDatabase.peekMessagingConfig>
const messagingCache = new Map<string, { stamp: string; value: NonNullable<MessagingPeek> }>()

/** peekMessagingConfig keyed by mtime + size; a failed peek serves the last good value, unless the file is refused. */
async function peekMessagingCached(filePath: string): Promise<MessagingPeek> {
  let stamp: string
  try {
    const st = await fsStat(filePath)
    stamp = `${st.mtimeMs}:${st.size}`
  } catch {
    messagingCache.delete(filePath)
    return null
  }
  const hit = messagingCache.get(filePath)
  if (hit && hit.stamp === stamp) return hit.value
  const value = AdfDatabase.peekMessagingConfig(filePath)
  if (value) {
    if (messagingCache.size >= PEEK_CACHE_MAX) messagingCache.delete(messagingCache.keys().next().value as string)
    messagingCache.set(filePath, { stamp, value })
    return value
  }
  return hit && !AdfDatabase.peekBootStatusDetailed(filePath).refused ? hit.value : null
}

/**
 * The folder tree under `dir` (a tracked folder or a folder inside one): .adf
 * files with their messaging fields, and subfolders that contain any. Async
 * walk, unchanged files are not reopened (mtime cache). Same depth and skip
 * rules as the autostart scan.
 */
export async function scanTrackedTree(
  settings: TrackedDirsSettings,
  input: unknown,
  pendingName: (filePath: string) => string | undefined = () => undefined,
): Promise<{ path: string; files: TrackedTreeEntry[] }> {
  if (typeof input !== 'string' || input.trim() === '') throw new TrackedDirError('path is required', 400)
  const raw = input.trim()
  if (!isAbsolute(raw)) throw new TrackedDirError('path must be an absolute path.', 400)
  const stored = storedDirs(settings)
  let root: string | undefined = storedMatch(stored, raw)
  let dir = root ?? raw
  let depthOffset = 0
  if (root === undefined) {
    // A folder inside a tracked folder (the sidebar expands subfolders).
    let canonical: string
    try { canonical = canonicalizePath(raw) } catch { canonical = raw }
    root = stored.find(d => { try { return containsPath(canonicalizePath(d), canonical) } catch { return false } })
    if (root === undefined) throw new TrackedDirError(`Not inside a tracked folder: ${raw}`, 404)
    dir = canonical
    try {
      depthOffset = relative(canonicalizePath(root), canonical).split(sep).filter(Boolean).length
    } catch { depthOffset = 0 }
  }
  const maxDepth = maxDepthOf(settings)
  const reviews = new AgentReviews(settings)
  const walk = async (current: string, depth: number): Promise<TrackedTreeEntry[]> => {
    if (depth > maxDepth) return []
    let entries: Dirent[]
    try { entries = await readdir(current, { withFileTypes: true }) } catch { return [] }
    const result: TrackedTreeEntry[] = []
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.adf')) continue
      const fp = join(current, e.name)
      const msg = await peekMessagingCached(fp)
      const boot = msg ? undefined : await peekBootStatusCachedAsync(fp)
      result.push({
        filePath: fp,
        fileName: e.name,
        agentName: basename(e.name, '.adf'),
        pendingName: pendingName(fp),
        canReceive: msg ? msg.receive : undefined,
        sendMode: msg?.mode,
        autonomous: msg?.autonomous,
        agentId: msg?.id,
        icon: msg?.icon,
        did: msg?.did,
        reviewed: msg?.id ? reviews.covers(msg, fp) : undefined,
        problem: boot && !boot.status ? unusableReason(boot) : undefined,
        isDirectory: false,
      })
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue
      const children = await walk(join(current, e.name), depth + 1)
      if (children.length > 0) result.push({ filePath: join(current, e.name), fileName: e.name, isDirectory: true, children })
    }
    return result
  }
  return { path: dir, files: await walk(dir, depthOffset) }
}

async function loadedFolderAgents(runtime: RuntimeService): Promise<Map<string, { id: string; name: string }>> {
  const loaded = new Map<string, { id: string; name: string }>()
  for (const agent of runtime.listAgents()) {
    if (!agent.filePath) continue
    try { loaded.set(await realpath(agent.filePath), { id: agent.id, name: agent.name }) } catch { /* path gone */ }
  }
  return loaded
}

/**
 * Each .adf under `dir` (the autostart scan's walk) and where it stands.
 * `failures` (filePath -> error) carries load errors from an autostart pass
 * that just ran, so they reach the owner instead of a bare "not loaded".
 */
async function folderAgents(
  runtime: RuntimeService,
  settings: TrackedDirsSettings,
  dir: string,
  maxDepth: number,
  options: { failures?: ReadonlyMap<string, string>; loaded?: ReadonlyMap<string, { id: string; name: string }> } = {},
): Promise<FolderAgent[]> {
  if (!await isDirectoryAsync(dir)) return []
  const loaded = options.loaded ?? await loadedFolderAgents(runtime)
  const reviews = new AgentReviews(settings)
  const describeFile = (filePath: string, peek: PeekResult): FolderAgent => {
    const fallbackName = basename(filePath, '.adf')
    // The asynchronous scanner already resolved each file's real path.
    const key = filePath
    const running = loaded.get(key)
    if (running) loadFailures.delete(key)
    const failure = options.failures?.get(filePath) ?? loadFailures.get(key)
    const boot = peek.status
    if (!boot || !peek.config) {
      if (running) return { filePath, name: running.name, agentId: running.id, status: 'loaded', autostart: false, reviewed: true }
      return {
        filePath,
        name: fallbackName,
        status: 'unreadable',
        autostart: false,
        reviewed: false,
        error: unusableReason(peek),
      }
    }
    const reviewed = reviews.covers(peek.config, filePath)
    const base = { filePath, name: boot.agentName || fallbackName, agentId: running?.id ?? boot.agentId, autostart: boot.autostart, reviewed }
    if (running) return { ...base, status: 'loaded' }
    const status: FolderAgentStatus = boot.hasEncryptedIdentity
      ? 'password_protected'
      : !reviewed ? 'needs_review' : boot.autostart ? 'stopped' : 'not_autostart'
    return failure ? { ...base, status, error: failure } : { ...base, status }
  }
  const agents: FolderAgent[] = []
  for (const filePath of await runtime.scanAdfFilesAsync([dir], maxDepth)) {
    // Yield between SQLite peeks too, including cache hits on large folders.
    await new Promise<void>(resolve => setImmediate(resolve))
    agents.push(describeFile(filePath, await peekBootStatusCachedAsync(filePath)))
  }
  return agents
}

/** The stored entry for `raw`: the exact string first (a missing folder cannot be canonicalized), then the same folder under any spelling. */
function storedMatch(existing: string[], raw: string): string | undefined {
  return existing.find(d => d === raw) ?? (isAbsolute(raw) ? existing.find(d => sameDir(d, raw)) : undefined)
}

/** GET /tracked-dirs/agents: the agents in one tracked folder and where each stands. */
export async function listFolderAgents(runtime: RuntimeService, settings: TrackedDirsSettings, input: unknown): Promise<FolderAgentsList> {
  if (typeof input !== 'string' || input.trim() === '') throw new TrackedDirError('path is required', 400)
  const raw = input.trim()
  const match = storedMatch(storedDirs(settings), raw)
  if (match === undefined) throw new TrackedDirError(`Not a tracked folder: ${raw}`, 404)
  return { path: match, agents: await folderAgents(runtime, settings, match, maxDepthOf(settings)) }
}

/**
 * GET /tracked-dirs/agents/all: every tracked folder with its agents and
 * where each stands (one scan per folder; peeks are cached by mtime).
 */
export async function listTrackedAgents(runtime: RuntimeService, settings: TrackedDirsSettings): Promise<TrackedAgentsList> {
  const maxDepth = maxDepthOf(settings)
  const folders: TrackedAgentsList['folders'] = []
  const dirs = storedDirs(settings)
  if (dirs.length === 0) return { maxDepth, folders }
  const loaded = await loadedFolderAgents(runtime)
  for (const dir of dirs) {
    const agents = await folderAgents(runtime, settings, dir, maxDepth, { loaded })
    folders.push({
      path: dir,
      exists: await isDirectoryAsync(dir),
      agentCount: agents.length,
      loadedCount: agents.filter(a => a.status === 'loaded').length,
      agents,
    })
  }
  return { maxDepth, folders }
}

async function describe(runtime: RuntimeService, dir: string, maxDepth: number): Promise<TrackedDirEntry> {
  const exists = await isDirectoryAsync(dir)
  return {
    path: dir,
    exists,
    agentCount: exists ? (await runtime.scanAdfFilesAsync([dir], maxDepth)).length : 0,
    loadedCount: loadedUnder(runtime, dir).length,
  }
}

export async function listTrackedDirs(runtime: RuntimeService, settings: TrackedDirsSettings): Promise<TrackedDirsList> {
  const maxDepth = maxDepthOf(settings)
  const directories: TrackedDirEntry[] = []
  for (const dir of storedDirs(settings)) directories.push(await describe(runtime, dir, maxDepth))
  return { maxDepth, directories }
}

/**
 * Track `input` now: validate, persist (settings.trackedDirectories), tell the
 * live daemon (`onChanged` → mesh tracked roots), then run the autostart pass
 * over it — review gate and all, exactly as at boot. `autostart: false`
 * (Studio) skips the pass: its agents start at the next daemon start.
 */
export async function trackDir(
  runtime: RuntimeService,
  settings: TrackedDirsSettings,
  input: unknown,
  onChanged?: (dirs: string[]) => void,
  opts: { autostart?: boolean } = {},
): Promise<TrackDirResult> {
  if (!settings.set) throw new TrackedDirError('Settings store is read-only.', 405)
  if (typeof input !== 'string' || input.trim() === '') throw new TrackedDirError('path is required', 400)
  const raw = input.trim()
  if (!isAbsolute(raw)) throw new TrackedDirError('path must be an absolute path.', 400)
  if (!existsSync(raw)) throw new TrackedDirError(`path does not exist: ${raw}`, 400)
  if (!isDirectory(raw)) throw new TrackedDirError(`path is not a directory: ${raw}`, 400)
  const dir = canonicalizePath(raw)

  const existing = storedDirs(settings)
  const coveredBy = existing.find(d => { try { return isSameOrSubPath(d, dir) } catch { return false } })
  if (coveredBy !== undefined) {
    const same = sameDir(coveredBy, dir)
    throw new TrackedDirError(
      same ? `Already tracked: ${coveredBy}` : `Already tracked through its parent folder ${coveredBy}`,
      409,
      { coveredBy },
    )
  }
  const absorbed = existing.filter(d => { try { return isSameOrSubPath(dir, d) } catch { return false } })
  const directories = [...existing.filter(d => !absorbed.includes(d)), dir]
  settings.set('trackedDirectories', directories)
  onChanged?.(directories)

  const maxDepth = maxDepthOf(settings)
  let autostart: RuntimeAutostartReport
  if (opts.autostart === false) {
    console.log(`[TrackedDirs] Tracking ${dir} without starting its agents (the client asked; they start at the next daemon start)`)
    autostart = { scanned: 0, started: [], skipped: [], failed: [] }
  } else {
    autostart = await runtime.autostartFromDirectories([dir], { maxDepth })
  }
  noteAutostartReport(autostart)
  const failures = new Map(autostart.failed.map(f => [f.filePath, f.error] as const))
  return {
    entry: await describe(runtime, dir, maxDepth),
    directories,
    absorbed,
    autostart,
    needsReview: autostart.skipped.filter(s => s.reason === 'unreviewed'),
    agents: await folderAgents(runtime, settings, dir, maxDepth, { failures }),
  }
}

/** Untrack `input` (never deletes files). `unload` also unloads the agents loaded from under it. */
export async function untrackDir(
  runtime: RuntimeService,
  settings: TrackedDirsSettings,
  input: unknown,
  opts: { unload?: boolean } = {},
  onChanged?: (dirs: string[]) => void,
): Promise<UntrackDirResult> {
  if (!settings.set) throw new TrackedDirError('Settings store is read-only.', 405)
  if (typeof input !== 'string' || input.trim() === '') throw new TrackedDirError('path is required', 400)
  const raw = input.trim()
  const existing = storedDirs(settings)
  const match = storedMatch(existing, raw)
  if (match === undefined) throw new TrackedDirError(`Not a tracked folder: ${raw}`, 404)

  const directories = existing.filter(d => d !== match)
  settings.set('trackedDirectories', directories)
  onChanged?.(directories)

  const unloaded: UntrackDirResult['unloaded'] = []
  if (opts.unload) {
    for (const agent of loadedUnder(runtime, match)) {
      await runtime.unloadAgent(agent.agentId)
      unloaded.push(agent)
    }
  }
  return { removed: match, directories, unloaded }
}
