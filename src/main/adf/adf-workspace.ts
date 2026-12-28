/**
 * ADF Workspace
 *
 * Provides read/write methods for tools and the runtime.
 * Backed by AdfDatabase (SQLite) - no temp directory extraction needed.
 */

import { brotliCompress, brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from 'zlib'
import { assertSafeBrotliRuntime } from '../utils/brotli-runtime-guard'
import { promisify } from 'util'
import { createPrivateKey, createPublicKey } from 'crypto'
import type { ContentBlock, LLMMessage } from '@shared/types/provider.types'
import type { WorkspaceDataScope } from '@shared/types/ipc.types'
import type {
  AgentConfig,
  AlfAgentCard,
  AuditConfig,
  CreateAgentOptions,
  FileProtectionLevel,
  MetaProtectionLevel,
  LoggingConfig,
  LoopTokenUsage,
  ContextBaseline,
  InboxMessage,
  OutboxMessage,
  Timer,
  TimerSchedule,
  InboxStatus,
  OutboxStatus,
  TaskEntry,
  TaskStatus
} from '@shared/types/adf-v02.types'
import { AdfDatabase, type AdfOpenOptions, type DbWriteOutcome, type LoopEntryRow, type StatementAnalysis, type WriteCheck } from './adf-database'
import { AUDIT_OFF, effectiveAudit } from '../../shared/utils/effective-audit'
import type { DbReadOptions, DbReadOutcome } from './db-reader'
import { ARCHIVE_MAX_SNAPSHOT_BYTES } from './archived-loop-page'
import { refuseOwnerFile } from './network-file'
import { SkillIndexer, skillsRegistryRefusal, type SkillIndexResult, type SkillIndexRunResult } from './skill-indexer'
import { existsAlready, fileRevision, staleRevision, staleRevisionMessage } from '../runtime/resource-revisions'
import { FILE_BATCH_MAX_BYTES, FILE_BATCH_MAX_FILES } from '../../shared/utils/file-batch'
import { vfsPathProblem } from '../../shared/utils/vfs-path'
import {
  deriveKey,
  generateSalt,
  encrypt,
  decrypt,
  getDefaultKdfParams,
  generateEd25519KeyPair,
  extractRawPublicKey,
  publicKeyToDid,
  type KdfParams
} from '../crypto/identity-crypto'
import {
  generateDek,
  createKeySlot,
  openKeySlot,
  createPasswordSlot,
  openPasswordSlot,
  sealWithDek,
  openWithDek,
  envelopeForPurpose,
  envelopeAlgo,
  envelopeFromAlgo,
  type EnvelopeName,
  type EnvelopeSlot,
  type KeySlotRecord,
  type PasswordSlotRecord
} from '../crypto/envelope-crypto'
import { currentSourceOrUnknown } from '../runtime/execution-context'
// Static import is cycle-free: emit-umbilical only pulls in the umbilical bus,
// the async-local execution context, and a type-only daemon bus reference —
// none of which reach back into the workspace.
import { emitUmbilicalEvent } from '../runtime/emit-umbilical'
// Cycle-free: derive-loop-config imports only shared types.
import { MAIN_LOOP } from './derive-loop-config'
import { applyFileRefChanges, isFileRefBlock, type FileRefChange } from '../../shared/utils/file-ref'

/** Off-event-loop brotli — see AdfWorkspace.runLoopMutation. */
const brotliCompressAsync = promisify(brotliCompress)

// Brotli quality 5 (not zlib's default 11): q11 is ~85x slower for ~26% smaller
// output on transcript-sized blobs, saturating the libuv pool (async) or freezing
// main (sync) at fleet scale. Decompression is quality-independent, so blobs
// written at q11 stay readable — only the compress cost changes.
const BROTLI_ARCHIVE_OPTS = { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } }

// Process-wide cap on concurrent off-transaction brotli compressions (A3). Even
// at q5, 50 agents compacting at once would enqueue 50 compress jobs onto the
// libuv pool and starve every other fsp.* — including backup's own rename/unlink
// and the foreground turn's file I/O. 2 permits keeps most of the pool free for
// I/O while still overlapping one compress with a commit. A direct hand-off to
// the next waiter (rather than permit++/re-acquire) avoids a wake-up gap.
let brotliCompressPermits = 2
const brotliCompressWaiters: Array<() => void> = []
async function acquireCompressSlot(): Promise<void> {
  if (brotliCompressPermits > 0) { brotliCompressPermits--; return }
  await new Promise<void>(resolve => { brotliCompressWaiters.push(resolve) })
}
function releaseCompressSlot(): void {
  const next = brotliCompressWaiters.shift()
  if (next) next()
  else brotliCompressPermits++
}

/** Compressed archive of the loop rows a destructive op is about to remove. */
type LoopArchive = { json: string; data: Buffer } | null

/**
 * Thrown by compactLoop when the rows the caller summarized are already gone
 * from the loop — another compaction (or a clear) archived them while the
 * caller's summarizer call was in flight. The caller's summary is stale and
 * must NOT be committed: doing so would archive the other compaction's result
 * plus every row written after it, behind a briefing that never saw them.
 */
export class LoopCompactionSupersededError extends Error {
  constructor(seq: number) {
    super(`compactLoop: source seq ${seq} no longer exists — another compaction or clear landed first`)
    this.name = 'LoopCompactionSupersededError'
  }
}

/** The protection a newly created file gets: the document and mind are no_delete, everything else none. */
export function defaultProtection(path: string): FileProtectionLevel {
  return path === 'mind.md' || path === 'README.md' || path === 'document.md' ? 'no_delete' : 'none'
}

/** One file of a `writeFilesAtomic` batch. Every file states its precondition. */
export interface AtomicFileWrite {
  path: string
  content: Buffer
  mimeType?: string
  /** `mustNotExist`: a create. `baseRevision`: an update over exactly that revision (W3-F). */
  expect: { mustNotExist: true; baseRevision?: undefined } | { mustNotExist?: undefined; baseRevision: number }
}

export type AtomicBatchErrorCode = 'invalid_request' | 'payload_too_large' | 'protected' | 'stale_revision'

/** A refused batch: nothing was written and nothing was emitted. */
export class AtomicBatchError extends Error {
  constructor(message: string, readonly code: AtomicBatchErrorCode, readonly path?: string, readonly details?: Record<string, unknown>) {
    super(message)
    this.name = 'AtomicBatchError'
  }
}

/** The structural checks of a batch, before any row is read: shape, paths, duplicates, bounds. */
export function validateAtomicBatch(files: ReadonlyArray<AtomicFileWrite>): void {
  if (!Array.isArray(files) || files.length === 0) throw new AtomicBatchError('A batch needs at least one file.', 'invalid_request')
  if (files.length > FILE_BATCH_MAX_FILES) throw new AtomicBatchError(`A batch carries at most ${FILE_BATCH_MAX_FILES} files (got ${files.length}).`, 'payload_too_large')
  const seen = new Set<string>()
  let total = 0
  for (const file of files) {
    const path = file?.path
    if (typeof path !== 'string' || vfsPathProblem(path) !== null) {
      throw new AtomicBatchError(`Invalid file path ${JSON.stringify(String(path).slice(0, 200))}.`, 'invalid_request', typeof path === 'string' ? path : undefined)
    }
    const refusal = skillsRegistryRefusal(path, 'write')
    if (refusal) throw new AtomicBatchError(refusal, 'invalid_request', path)
    if (seen.has(path)) throw new AtomicBatchError(`"${path}" appears twice in the batch.`, 'invalid_request', path)
    seen.add(path)
    if (!Buffer.isBuffer(file.content)) throw new AtomicBatchError(`"${path}" has no content.`, 'invalid_request', path)
    const expect = file.expect
    const create = expect?.mustNotExist === true
    const update = typeof expect?.baseRevision === 'number' && Number.isSafeInteger(expect.baseRevision) && expect.baseRevision >= 0
    if (create === update) {
      throw new AtomicBatchError(`"${path}" needs exactly one precondition: mustNotExist, or the baseRevision it was read at.`, 'invalid_request', path)
    }
    total += file.content.length
    if (total > FILE_BATCH_MAX_BYTES) throw new AtomicBatchError(`A batch carries at most ${FILE_BATCH_MAX_BYTES} bytes.`, 'payload_too_large', path)
  }
}

/**
 * Thrown (and caught) inside runLoopMutation's transaction when the loop table
 * changed while the archive was being compressed. A symbol, not an Error, so it
 * can never be confused with a genuine failure from the commit body.
 */
const LOOP_REVISION_CHANGED = Symbol('adf:loop-revision-changed')

/**
 * The membrane-facing cognition stream. Every workspace is bound to a loop;
 * unbound instances (the singleton every existing call site holds) are bound
 * here, so pre-loops agents behave byte-identically.
 *
 * Defined once in derive-loop-config; re-exported here for the call sites that
 * reach for it alongside AdfWorkspace.
 */
export { MAIN_LOOP }

/** adf_meta key of the main loop's context baseline; side loops append `:<loop>`. */
export const CONTEXT_BASELINE_META_KEY = 'context_baseline_tokens'

/** The abort reason of a task run stopped with its agent (abortTaskRuns). */
export const TASK_RUN_AGENT_STOPPED = new DOMException('Agent stopped before the task finished', 'AbortError')
/** The error of a task whose run was still running when its file closed. */
export const TASK_RUN_LEFT_RUNNING = 'The agent file closed while the task was still running, so its result is not recorded.'

/**
 * Envelope lifecycle state (ADF_IDENTITY_SPEC D10):
 *  - absent:   no descriptor row — pre-envelope file
 *  - unlocked: DEK cached in memory for this workspace instance
 *  - locked:   a password slot exists; prompt to unlock
 *  - foreign:  slots exist but none opened — file from another owner/runtime
 */
export type EnvelopeState = 'absent' | 'unlocked' | 'locked' | 'foreign'

/**
 * Emitted after a VFS mutation succeeds. This is intentionally owned by the
 * workspace rather than individual tools so Studio, agents, lambdas, imports,
 * transfers, and runtime APIs all have one reliable file-change path.
 */
export interface WorkspaceFileChange {
  path: string
  operation: 'created' | 'modified' | 'deleted'
  /** Text content is included only when the file is text-like, for diffing. */
  content?: string
  previousContent?: string
  source: string
  metadata: {
    mime_type: string | null
    size: number
    protection: FileProtectionLevel
    authorized: boolean
    created_at: string
    updated_at: string
  } | null
}

export type { WorkspaceDataScope }

export interface EnvelopeRecipients {
  ownerDid: string
  ownerEncPublicKey: Buffer
  runtimeDid: string
  runtimeEncPublicKey: Buffer
}

const ENVELOPE_NAMES: EnvelopeName[] = ['identity', 'credentials']
const ENVELOPE_PURPOSE_PREFIX = 'crypto:envelope:'

/**
 * The nth name for a file path: n = 1 is the path itself, later ones put
 * `-n` before the extension (`a/report.pdf` → `a/report-2.pdf`). A leading
 * dot is part of the name, not an extension (`.env` → `.env-2`).
 */
export function numberedPath(path: string, n: number): string {
  if (n <= 1) return path
  const slash = path.lastIndexOf('/')
  const dot = path.lastIndexOf('.')
  if (dot <= slash + 1) return `${path}-${n}`
  return `${path.slice(0, dot)}-${n}${path.slice(dot)}`
}

import { isReservedMcpRuntimePurpose } from '../../shared/utils/mcp-config'
export { isReservedMcpRuntimePurpose }

/**
 * Owner-policy lock over agent access to a reserved MCP runtime identity
 * purpose. This is a LOCK the owner holds, NOT a hardcoded capability wall:
 * an agent *may not* read/write these today because the owner's policy is
 * locked, not because the agent is permanently incapable. Denial belongs in
 * policy so that when owner-granted identity sovereignty lands, granting an
 * agent authority over its own credentials is a policy flip, not a code change.
 *
 * Default: LOCKED (read+write) for reserved purposes — the 99% case. The
 * grant source is sovereignty-track and MUST be owner-controlled and never
 * agent-writable (an agent cannot unlock itself); no such grant exists yet, so
 * both stay locked. Non-reserved purposes are not governed here.
 *
 * NOTE: this is distinct from crypto key material (CODE_FORBIDDEN_PURPOSES),
 * which is a true absolute — signing/envelope/kdf rows are never code-readable
 * for the crypto system to hold, and that is integrity, not policy.
 */
export function mcpRuntimeIdentityAccess(purpose: string): { readUnlocked: boolean; writeUnlocked: boolean } {
  if (!isReservedMcpRuntimePurpose(purpose)) return { readUnlocked: true, writeUnlocked: true }
  return { readUnlocked: false, writeUnlocked: false }
}

/** Throws unless `privateKey` (PKCS8 DER) is Ed25519 and `publicKey` (SPKI DER) is its public half. */
function assertEd25519Pair(privateKey: Buffer, publicKey: Buffer): void {
  const priv = createPrivateKey({ key: privateKey, format: 'der', type: 'pkcs8' })
  if (priv.asymmetricKeyType !== 'ed25519') throw new Error('Adopted identity key is not Ed25519')
  const derived = createPublicKey(priv).export({ type: 'spki', format: 'der' })
  if (!Buffer.from(derived).equals(publicKey)) throw new Error('Adopted identity public key does not match its private key')
}

/**
 * Key purposes an agent's own code may never WRITE (set_identity from code,
 * shell `export`). The whole `crypto:*` namespace is runtime-owned key material
 * — signing keys, envelope descriptors, KDF salt/params — and letting code
 * overwrite any of it lets an agent swap its identity or wedge its own
 * envelopes. Owner/UI and runtime writers use setIdentity directly and are not
 * subject to this; only the code-facing setIdentityFromCode sink enforces it.
 * This is the write-side mirror of AdfWorkspace.CODE_FORBIDDEN_PURPOSES, which
 * governs code reads.
 */
const CODE_FORBIDDEN_WRITE_RE = /^crypto:/
export function isCodeForbiddenIdentityWrite(purpose: string): boolean {
  return CODE_FORBIDDEN_WRITE_RE.test(purpose)
}

/** A loop row's content blocks; an unreadable row has none. */
function parseLoopContent(json: string): ContentBlock[] {
  try {
    const parsed: unknown = JSON.parse(json)
    return Array.isArray(parsed) ? parsed as ContentBlock[] : []
  } catch {
    return []
  }
}

export class AdfWorkspace {
  private db: AdfDatabase
  private filePath: string
  private autoCheckpointTimer: NodeJS.Timeout | null = null
  /** Randomized start delay for the checkpoint interval — see startAutoCheckpoint. */
  private autoCheckpointStartTimer: NodeJS.Timeout | null = null
  private static readonly AUTO_CHECKPOINT_MS = 10_000
  /** Unwrapped envelope DEKs with the descriptor each belongs to, per open workspace instance. Never persisted. Read through dekFor(). */
  private envelopeDeks = new Map<EnvelopeName, { dek: Buffer; descriptor: string | null }>()
  private onFileChangeCallback: ((change: WorkspaceFileChange) => void) | null = null
  private onDataChangeCallback: ((scope: WorkspaceDataScope) => void) | null = null
  /** Abort handles of the task runs in flight, by task id — see startTaskRun. Memory only. */
  private readonly taskRuns = new Map<string, AbortController>()
  /** Reindexes skills/*\/SKILL.md → skills-registry.json off the write choke point. */
  private skillIndexer: SkillIndexer
  private onSkillRegistryChangedCallback: ((json: string, result: SkillIndexResult) => void) | null = null

  /** The cognition stream this instance is bound to — see forLoop(). */
  private boundLoop: string = MAIN_LOOP
  /** On a forLoop() view, the root workspace it delegates to; unset on the root. */
  private loopHost: AdfWorkspace | null = null

  /** Card builder function, registered by mesh-manager when the agent is served. */
  _cardBuilder?: () => AlfAgentCard | null

  /** Provider metadata from the last LLM response (e.g. rate limits). Set by the executor. */
  _providerMeta?: Record<string, unknown>

  constructor(db: AdfDatabase, filePath: string) {
    this.db = db
    this.filePath = filePath
    this.skillIndexer = new SkillIndexer(this, {
      onRegistryChanged: (json, result) => this.onSkillRegistryChangedCallback?.(json, result),
      onError: (message) => {
        try { this.insertLog('warn', 'runtime', 'skill_index', null, message) } catch { /* diagnostic only */ }
      },
    })
    this.startAutoCheckpoint()
  }

  static open(filePath: string, options?: AdfOpenOptions): AdfWorkspace {
    const db = AdfDatabase.open(filePath, options)
    const workspace = new AdfWorkspace(db, filePath)
    workspace.materializeSkillRegistry()
    return workspace
  }

  static create(
    filePath: string,
    options: CreateAgentOptions
  ): AdfWorkspace {
    const db = AdfDatabase.create(filePath, options)
    const workspace = new AdfWorkspace(db, filePath)
    workspace.materializeSkillRegistry()
    return workspace
  }

  /**
   * Write `skills-registry.json` at open, even for an agent with no skills at
   * all — an empty catalog is still a catalog. The prompt embeds
   * `{{skills-registry.json}}` unconditionally, so a workspace that never wrote
   * the file would render a missing-file marker into every system prompt.
   * Best-effort: a workspace that cannot be indexed still opens.
   */
  private materializeSkillRegistry(): void {
    try { this.refreshSkillIndex() } catch { /* diagnostics land in adf_logs */ }
  }

  getFilePath(): string {
    return this.filePath
  }

  /**
   * A view of this workspace bound to `loopName`: loop reads/writes filter to
   * that stream, and logs/tasks/timers/audit rows are stamped with it. Nothing
   * else changes — the .adf file, identity, credentials, and Studio wiring are
   * the agent's, not the loop's.
   *
   * Implemented as a prototype-delegating view (`Object.create(root)`), NOT a
   * fresh instance: `envelopeDeks`, `onFileChangeCallback`, `_cardBuilder` and
   * the config/logging caches are per-instance private state, so a constructed
   * sibling would start with an empty dek map (sealed-credential reads silently
   * return null) and a null file-change sink (side-loop writes never reach
   * Studio). Delegation also means callbacks registered on the root LATER are
   * still seen here, and it deliberately skips the constructor so a view never
   * starts a second auto-checkpoint timer on the same database.
   *
   * Views are cheap and stateless; callers may make one per turn.
   */
  forLoop(loopName: string): AdfWorkspace {
    const root = this.getRoot()
    if (loopName === root.boundLoop) return root
    const scoped = Object.create(root) as AdfWorkspace
    // Own properties shadow the root's; every other field reads through.
    scoped.boundLoop = loopName
    scoped.loopHost = root
    return scoped
  }

  /** The loop stream this workspace instance is bound to. */
  getLoopName(): string {
    return this.boundLoop
  }

  /**
   * The root workspace behind this instance — itself on a root, the host on a
   * forLoop() view. Every per-agent (not per-loop) mutable field MUST be written
   * through this: a plain `this.field = x` on a view creates an own property that
   * shadows the root's forever, so the root's value never changes and sibling
   * views never see the write. Reads may go through the prototype as usual.
   * Also the correct identity for external per-agent keying (see file-lock).
   */
  getRoot(): AdfWorkspace {
    return this.loopHost ?? this
  }

  // ===========================================================================
  // Document Access
  // ===========================================================================

  readDocument(): string {
    const doc = this.db.getDocument()
    return doc?.content ?? ''
  }

  writeDocument(content: string): void {
    const doc = this.db.getDocument()
    const path = doc?.path ?? 'README.md'
    this.writeFile(path, content, 'no_delete')
  }

  getDocumentPath(): string {
    const doc = this.db.getDocument()
    return doc?.path ?? 'README.md'
  }

  readMind(): string {
    return this.db.getMind()
  }

  writeMind(content: string): void {
    this.writeFile('mind.md', content, 'no_delete')
  }

  // ===========================================================================
  // Identity / Keystore
  // ===========================================================================

  getIdentity(purpose: string): string | null {
    // Envelope-encrypted rows decrypt transparently while their envelope is
    // unlocked, so existing consumers are agnostic to at-rest encryption.
    const row = this.db.getIdentityRaw(purpose)
    if (!row) return null
    const envelope = envelopeFromAlgo(row.encryption_algo)
    if (envelope) {
      const dek = this.dekFor(envelope)
      if (!dek) return null
      return openWithDek(row.value, dek)?.toString('utf-8') ?? null
    }
    return this.db.getIdentity(purpose)
  }

  /**
   * Store an identity value. `codeAccess` only applies when the key is
   * created — an existing key keeps its current code_access flag.
   * When the covering envelope is unlocked the value is sealed under its DEK;
   * otherwise it is stored plain (pre-envelope files keep working unchanged;
   * a new row written while the envelope is locked is sealed on a later
   * unlock). Overwriting an existing SEALED row while its envelope is locked
   * is refused: the plain write would destroy the only copy of that secret.
   */
  setIdentity(purpose: string, value: string, codeAccess = false): void {
    const envelope = envelopeForPurpose(purpose)
    const dek = envelope ? this.dekFor(envelope) : undefined
    if (envelope && dek) {
      const existed = this.db.getIdentityRow(purpose) !== null
      this.db.setIdentityRaw(purpose, sealWithDek(Buffer.from(value, 'utf-8'), dek), envelopeAlgo(envelope), null, null)
      if (!existed && codeAccess) this.db.setIdentityCodeAccess(purpose, true)
      return
    }
    const existingAlgo = this.db.getIdentityRow(purpose)?.encryption_algo
    if (existingAlgo && envelopeFromAlgo(existingAlgo)) {
      throw new Error(
        `Cannot store "${purpose}" — its current value is sealed in the ${envelopeFromAlgo(existingAlgo)} envelope, which is ` +
        `${this.getEnvelopeState(envelopeFromAlgo(existingAlgo)!)} in this process; an unsealed write would destroy it. ` +
        'Make the owner identity available (or open the agent in ADF Studio) and retry.',
      )
    }
    this.db.setIdentity(purpose, value, codeAccess)
  }

  /**
   * Code-facing identity write (set_identity from code, shell `export`).
   * Rejects runtime-owned key material — the whole `crypto:*` namespace and
   * owner-locked reserved MCP runtime purposes — so agent code can store its
   * own credentials but never overwrite signing/envelope/KDF rows or a locked
   * MCP token store. Owner/UI/runtime callers keep using setIdentity directly.
   * Throws a plain Error on a forbidden purpose; created keys get code_access
   * so the agent can read them back with get_identity.
   */
  setIdentityFromCode(purpose: string, value: string): void {
    if (isCodeForbiddenIdentityWrite(purpose)) {
      throw new Error(
        `"${purpose}" is runtime-managed key material (crypto:*) and cannot be written from agent code.`
      )
    }
    if (isReservedMcpRuntimePurpose(purpose) && !mcpRuntimeIdentityAccess(purpose).writeUnlocked) {
      throw new Error(
        `"${purpose}" is a runtime-managed MCP identity, locked by owner policy — agent code may not write it.`
      )
    }
    this.setIdentity(purpose, value, true)
  }

  /**
   * Store an identity value ONLY if it can be sealed under its covering
   * envelope's DEK — never falls back to plaintext. For high-value rows
   * (credential files, token stores) where an unsealed write is worse than
   * a failed one. Throws a plain error when the envelope is locked/absent.
   */
  setIdentitySealed(purpose: string, value: string, codeAccess = false): void {
    const envelope = envelopeForPurpose(purpose)
    if (!envelope) {
      throw new Error(`Cannot seal identity value for "${purpose}" — the purpose is not covered by an envelope.`)
    }
    const dek = this.dekFor(envelope)
    if (!dek) {
      throw new Error(
        `Cannot store "${purpose}" — the ${envelope} envelope is locked in this runtime, and this value must never be written unsealed. ` +
        'Make the owner identity available (adf identity restore or adf identity unlock) and open the agent once.',
      )
    }
    const existed = this.db.getIdentityRow(purpose) !== null
    this.db.setIdentityRaw(purpose, sealWithDek(Buffer.from(value, 'utf-8'), dek), envelopeAlgo(envelope), null, null)
    if (!existed && codeAccess) this.db.setIdentityCodeAccess(purpose, true)
  }

  deleteIdentity(purpose: string): boolean {
    return this.db.deleteIdentity(purpose)
  }

  deleteIdentityByPrefix(prefix: string): number {
    return this.db.deleteIdentityByPrefix(prefix)
  }

  listIdentityPurposes(prefix?: string): string[] {
    return this.db.listIdentityPurposes(prefix)
  }

  // ===========================================================================
  // Password-Protected Identity
  // ===========================================================================

  isPasswordProtected(): boolean {
    return this.db.isPasswordProtected()
  }

  /**
   * Unlock a password-protected ADF by deriving the key and test-decrypting.
   * Throws if the password is wrong.
   */
  unlockWithPassword(password: string): Buffer {
    const saltHex = this.db.getIdentity('crypto:kdf:salt')
    const kdfJson = this.db.getIdentity('crypto:kdf:params')
    if (!saltHex || !kdfJson) {
      throw new Error('No password salt/params found')
    }
    const salt = Buffer.from(saltHex, 'hex')
    const kdfParams: KdfParams = JSON.parse(kdfJson)
    const derivedKey = deriveKey(password, salt, kdfParams)

    // Test-decrypt any encrypted row to verify the password
    const allRows = this.db.getAllIdentityRaw()
    const encryptedRow = allRows.find((r) => r.encryption_algo !== 'plain' && r.salt)
    if (!encryptedRow) {
      throw new Error('No encrypted identity rows found')
    }
    // This will throw if auth tag doesn't match (wrong password)
    decrypt(encryptedRow.value, derivedKey, encryptedRow.salt!)
    return derivedKey
  }

  /**
   * True when the derived key decrypts this file's password-encrypted rows —
   * the same test unlockWithPassword performs. A file with no
   * password-encrypted rows verifies trivially: there is nothing to disprove
   * the key against, and legacy password-protected files often lack specific
   * rows (e.g. crypto:signing:private_key — key minting skips
   * password-protected files), so probing one fixed purpose misreads
   * row-missing as key-stale.
   */
  verifyDerivedKey(derivedKey: Buffer): boolean {
    const encryptedRow = this.db.getAllIdentityRaw().find((r) => r.encryption_algo !== 'plain' && r.salt)
    if (!encryptedRow) return true
    try {
      decrypt(encryptedRow.value, derivedKey, encryptedRow.salt!)
      return true
    } catch {
      return false
    }
  }

  /**
   * Set a password on the identity keystore: encrypt ALL identity rows.
   */
  setPassword(password: string): Buffer {
    const salt = generateSalt()
    const kdfParams = getDefaultKdfParams()
    const derivedKey = deriveKey(password, salt, kdfParams)

    // Encrypt all identity rows. Envelope descriptors stay plain — they hold
    // only wrapped material and must stay readable for slot inspection;
    // env:* rows are already sealed and are skipped by the 'plain' guard.
    const rows = this.db.getAllIdentityRaw()
    this.db.scrubbed(() => {
      for (const row of rows) {
        if (row.encryption_algo !== 'plain') continue
        if (row.purpose.startsWith(ENVELOPE_PURPOSE_PREFIX)) continue
        const plaintext = row.value
        const { ciphertext, iv } = encrypt(plaintext, derivedKey)
        this.db.setIdentityRaw(
          row.purpose, ciphertext, 'aes-256-gcm', iv,
          JSON.stringify(kdfParams)
        )
      }

      // Store salt and kdf params in identity
      this.db.setIdentity('crypto:kdf:salt', salt.toString('hex'))
      this.db.setIdentity('crypto:kdf:params', JSON.stringify(kdfParams))
    })

    return derivedKey
  }

  /**
   * Remove the password: decrypt ALL rows back to plain and clear KDF params.
   */
  removePassword(derivedKey: Buffer): void {
    const rows = this.db.getAllIdentityRaw()
    this.db.scrubbed(() => {
      for (const row of rows) {
        if (row.encryption_algo === 'plain') continue
        if (!row.salt) continue
        const plaintext = decrypt(row.value, derivedKey, row.salt)
        this.db.setIdentityRaw(
          row.purpose, plaintext, 'plain', null, null
        )
      }
      // Clear KDF params from identity
      this.db.deleteIdentity('crypto:kdf:salt')
      this.db.deleteIdentity('crypto:kdf:params')
    })
  }

  /**
   * Change the password: decrypt with old key, re-encrypt with new.
   */
  changePassword(oldDerivedKey: Buffer, newPassword: string): Buffer {
    const newSalt = generateSalt()
    const kdfParams = getDefaultKdfParams()
    const newDerivedKey = deriveKey(newPassword, newSalt, kdfParams)

    const rows = this.db.getAllIdentityRaw()
    this.db.scrubbed(() => {
      for (const row of rows) {
        // env:* rows (salt-less) and envelope descriptors are not password-keyed
        if (row.purpose.startsWith(ENVELOPE_PURPOSE_PREFIX)) continue
        let plaintext: Buffer
        if (row.encryption_algo === 'plain') {
          plaintext = row.value
        } else {
          if (!row.salt) continue
          plaintext = decrypt(row.value, oldDerivedKey, row.salt)
        }
        const { ciphertext, iv } = encrypt(plaintext, newDerivedKey)
        this.db.setIdentityRaw(
          row.purpose, ciphertext, 'aes-256-gcm', iv,
          JSON.stringify(kdfParams)
        )
      }

      this.db.setIdentity('crypto:kdf:salt', newSalt.toString('hex'))
      this.db.setIdentity('crypto:kdf:params', JSON.stringify(kdfParams))
    })

    return newDerivedKey
  }

  getIdentityDecrypted(purpose: string, derivedKey: Buffer | null): string | null {
    const row = this.db.getIdentityRaw(purpose)
    if (row && envelopeFromAlgo(row.encryption_algo)) return this.getIdentity(purpose)
    return this.db.getIdentityDecrypted(purpose, derivedKey)
  }

  /** Purposes never readable from agent code, regardless of code_access (spec D13). */
  private static readonly CODE_FORBIDDEN_PURPOSES = /^crypto:(signing|envelope|kdf):/

  /**
   * Identity read for agent code execution (get_identity): enforces the
   * code_access flag AND hard-blocks key material — signing keys, envelope
   * descriptors, and KDF rows are runtime-only even if someone flips
   * code_access on them.
   */
  getIdentityForCode(purpose: string, derivedKey: Buffer | null): string | null {
    if (AdfWorkspace.CODE_FORBIDDEN_PURPOSES.test(purpose)) return null
    // Reserved MCP runtime identity (sealed OAuth tokens, credential files):
    // governed by owner policy, LOCKED by default (see mcpRuntimeIdentityAccess).
    // Locked ⇒ code cannot read it, regardless of the row's code_access flag —
    // so a pre-seeded/poisoned flag can't leak the token. When an owner grants
    // read, this opens; today it is always locked. Not a permanent wall.
    if (isReservedMcpRuntimePurpose(purpose) && !mcpRuntimeIdentityAccess(purpose).readUnlocked) return null
    const row = this.db.getIdentityRow(purpose)
    if (!row?.code_access) return null
    return this.getIdentityDecrypted(purpose, derivedKey)
  }

  listIdentityEntries(): Array<{ purpose: string; encrypted: boolean; code_access: boolean }> {
    return this.db.listIdentityEntries()
  }

  getIdentityRow(purpose: string): { purpose: string; code_access: boolean; encryption_algo: string } | null {
    return this.db.getIdentityRow(purpose)
  }

  setIdentityCodeAccess(purpose: string, codeAccess: boolean): boolean {
    return this.db.setIdentityCodeAccess(purpose, codeAccess)
  }

  // ===========================================================================
  // Envelopes (ADF_IDENTITY_SPEC D5/D6/D9/D10)
  // ===========================================================================

  hasEnvelopes(): boolean {
    return this.db.getIdentityRow(ENVELOPE_PURPOSE_PREFIX + 'identity') !== null
  }

  readEnvelopeSlots(name: EnvelopeName): EnvelopeSlot[] | null {
    const raw = this.db.getIdentity(ENVELOPE_PURPOSE_PREFIX + name)
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed?.slots) ? (parsed.slots as EnvelopeSlot[]) : null
    } catch {
      return null
    }
  }

  private writeEnvelopeSlots(name: EnvelopeName, slots: EnvelopeSlot[]): void {
    // Descriptors stay plain: they hold only wrapped material and must be
    // readable without unlocking anything (slot inspection, claim detection).
    this.db.setIdentity(ENVELOPE_PURPOSE_PREFIX + name, JSON.stringify({ v: 1, slots }))
  }

  private cacheDek(name: EnvelopeName, dek: Buffer): void {
    this.envelopeDeks.set(name, { dek, descriptor: this.db.getIdentity(ENVELOPE_PURPOSE_PREFIX + name) })
  }

  /**
   * The envelope's cached DEK, or undefined when it is not unlocked here.
   * Another connection to the file may have replaced the key
   * (replaceSharePassword) after this one cached it: a value sealed under the
   * old key could never be opened again. So a DEK whose descriptor changed is
   * checked first, and forgotten when it is no longer the envelope's.
   */
  private dekFor(name: EnvelopeName): Buffer | undefined {
    const cached = this.envelopeDeks.get(name)
    if (!cached) return undefined
    const descriptor = this.db.getIdentity(ENVELOPE_PURPOSE_PREFIX + name)
    if (descriptor === cached.descriptor) return cached.dek
    if (descriptor !== null && this.isEnvelopeDek(name, cached)) {
      cached.descriptor = descriptor
      return cached.dek
    }
    this.envelopeDeks.delete(name)
    return undefined
  }

  /** Whether a DEK cached under an earlier descriptor still is the envelope's: it opens a sealed row or, with none sealed, a slot is unchanged. */
  private isEnvelopeDek(name: EnvelopeName, cached: { dek: Buffer; descriptor: string | null }): boolean {
    const algo = envelopeAlgo(name)
    const sealed = this.db.getAllIdentityRaw().filter((r) => r.encryption_algo === algo)
    if (sealed.length > 0) return sealed.some((r) => openWithDek(r.value, cached.dek) !== null)
    const earlier = cached.descriptor ?? ''
    return (this.readEnvelopeSlots(name) ?? []).some((s) => earlier.includes(JSON.stringify(s.wrapped_dek)))
  }

  /**
   * Create both envelopes with owner + runtime key slots (D5/D6). Idempotent —
   * an existing descriptor is left untouched. DEKs are cached, so subsequent
   * setIdentity calls seal automatically.
   */
  provisionEnvelopes(recipients: EnvelopeRecipients): void {
    for (const name of ENVELOPE_NAMES) {
      if (this.db.getIdentityRow(ENVELOPE_PURPOSE_PREFIX + name) !== null) continue
      const dek = generateDek()
      this.writeEnvelopeSlots(name, [
        createKeySlot(dek, name, 'owner', recipients.ownerDid, recipients.ownerEncPublicKey),
        createKeySlot(dek, name, 'runtime', recipients.runtimeDid, recipients.runtimeEncPublicKey)
      ])
      this.cacheDek(name, dek)
    }
  }

  getEnvelopeState(name: EnvelopeName): EnvelopeState {
    if (this.dekFor(name)) return 'unlocked'
    const slots = this.readEnvelopeSlots(name)
    if (!slots) return 'absent'
    return slots.some((s) => s.type === 'password') ? 'locked' : 'foreign'
  }

  /**
   * D10 unwrap cascade: runtime slot → owner slot. On an owner-slot unlock a
   * runtime slot for this install is added (re-wrap), so the seed-derived key
   * is needed at most once per file per machine. Password slots are not tried
   * here — they prompt on demand via unlockEnvelopeWithPassword.
   */
  unlockEnvelopes(keys: {
    runtimeEncPrivateKey?: Buffer | null
    ownerEncPrivateKey?: Buffer | null
    reWrapRuntime?: { did: string; encPublicKey: Buffer }
  }): Record<EnvelopeName, EnvelopeState> {
    for (const name of ENVELOPE_NAMES) {
      if (this.dekFor(name)) continue
      const slots = this.readEnvelopeSlots(name)
      if (!slots) continue

      let dek: Buffer | null = null
      let viaOwner = false
      for (const slot of slots) {
        if (slot.type === 'password') continue
        const record = slot as KeySlotRecord
        const key = record.type === 'runtime' ? keys.runtimeEncPrivateKey : keys.ownerEncPrivateKey
        if (!key) continue
        dek = openKeySlot(record, name, key)
        if (dek) {
          viaOwner = record.type === 'owner'
          break
        }
      }
      if (!dek) continue

      this.cacheDek(name, dek)
      if (viaOwner && keys.reWrapRuntime) {
        const kept = slots.filter(
          (s) => s.type === 'password' || s.type === 'owner' || (s as KeySlotRecord).recipient_did !== keys.reWrapRuntime!.did
        )
        kept.push(createKeySlot(dek, name, 'runtime', keys.reWrapRuntime.did, keys.reWrapRuntime.encPublicKey))
        this.writeEnvelopeSlots(name, kept)
      }
    }
    return {
      identity: this.getEnvelopeState('identity'),
      credentials: this.getEnvelopeState('credentials')
    }
  }

  /** Try a password slot (D12 recipient flow). Returns true when the envelope unlocks. */
  unlockEnvelopeWithPassword(name: EnvelopeName, password: string): boolean {
    if (this.dekFor(name)) return true
    const slots = this.readEnvelopeSlots(name)
    if (!slots) return false
    for (const slot of slots) {
      if (slot.type !== 'password') continue
      const dek = openPasswordSlot(slot as PasswordSlotRecord, password)
      if (dek) {
        this.cacheDek(name, dek)
        return true
      }
    }
    return false
  }

  /**
   * Add a password slot (D12 share flow). Identity envelopes never get one —
   * identity is non-transferable; only credentials may travel by password.
   * Requires the envelope to be unlocked (the DEK is being re-wrapped).
   */
  addEnvelopePasswordSlot(name: EnvelopeName, password: string): void {
    if (name === 'identity') throw new Error('The identity envelope cannot carry a password slot')
    const dek = this.dekFor(name)
    if (!dek) throw new Error(`Envelope "${name}" is not unlocked`)
    const slots = this.readEnvelopeSlots(name) ?? []
    slots.push(createPasswordSlot(dek, password))
    this.writeEnvelopeSlots(name, slots)
  }

  /**
   * Add (or replace, by recipient_did) a key slot on an unlocked envelope —
   * the mcp-credential-identity Phase C flow uses this to wrap the
   * credentials DEK to a trusted daemon's X25519 key. Like the password-slot
   * path, the identity envelope never gets extra slots: identity is bound to
   * this owner/runtime pair; only credentials may gain recipients.
   */
  addEnvelopeKeySlot(
    name: EnvelopeName,
    type: 'owner' | 'runtime',
    recipientDid: string,
    recipientPublicRaw: Buffer
  ): void {
    if (name === 'identity') throw new Error('The identity envelope cannot gain additional key slots')
    const dek = this.dekFor(name)
    if (!dek) throw new Error(`Envelope "${name}" is not unlocked`)
    const slots = (this.readEnvelopeSlots(name) ?? []).filter(
      (s) => s.type === 'password' || (s as KeySlotRecord).recipient_did !== recipientDid
    )
    slots.push(createKeySlot(dek, name, type, recipientDid, recipientPublicRaw))
    this.writeEnvelopeSlots(name, slots)
  }

  /**
   * Remove a key slot by recipient_did (Phase C daemon-key revocation).
   * Removing a slot only narrows access, so no unlock is required. Returns
   * true when a slot was removed.
   */
  removeEnvelopeKeySlot(name: EnvelopeName, recipientDid: string): boolean {
    const slots = this.readEnvelopeSlots(name)
    if (!slots) return false
    const kept = slots.filter(
      (s) => s.type === 'password' || (s as KeySlotRecord).recipient_did !== recipientDid
    )
    if (kept.length === slots.length) return false
    this.db.scrubbed(() => this.writeEnvelopeSlots(name, kept))
    return true
  }

  /**
   * Replace the credentials password slots with one for `password`, or drop
   * them (null). Only the explicit owner controls call this (share-password
   * set and remove, legacy convert) — adoption and claim never do: password
   * slots persist through both.
   *
   * A password that is replaced or removed takes the DEK with it: whoever
   * opened an earlier copy with it holds that DEK, and must not open what is
   * stored later. So the credentials rows are re-sealed under a new DEK and
   * the key slots wrapped to it, for which `slotKeys` gives each recipient's
   * X25519 public key by slot label (recipient_did). The DEK stays when that
   * would cost someone their access: a key slot whose public key is not known
   * here (another install of the owner), no key slot left to open the
   * envelope, or an envelope that is not unlocked here.
   *
   * One transaction: a failure leaves the file, and the DEK held here, as
   * they were.
   */
  replaceSharePassword(password: string | null, slotKeys: ReadonlyMap<string, Buffer> = new Map()): { replaced: boolean; rekeyed: boolean } {
    const name = 'credentials'
    if (password !== null && !this.dekFor(name)) throw new Error(`Envelope "${name}" is not unlocked`)
    if (password === null && !(this.readEnvelopeSlots(name) ?? []).some((s) => s.type === 'password')) {
      return { replaced: false, rekeyed: false }
    }
    const result = this.db.scrubbed(() => {
      const dek = this.dekFor(name)
      const slots = this.readEnvelopeSlots(name) ?? []
      const keySlots = slots.filter((s): s is KeySlotRecord => s.type !== 'password')
      const replaced = keySlots.length !== slots.length
      const rekeyed = !!dek && replaced &&
        (password !== null || keySlots.length > 0) &&
        keySlots.every((s) => (s.type === 'owner' || s.type === 'runtime') && slotKeys.has(s.recipient_did))
      const nextDek = rekeyed ? generateDek() : dek
      const next: EnvelopeSlot[] = rekeyed
        ? keySlots.map((s) => createKeySlot(nextDek!, name, s.type, s.recipient_did, slotKeys.get(s.recipient_did)!))
        : [...keySlots]
      if (password !== null) next.push(createPasswordSlot(nextDek!, password))
      if (rekeyed) {
        const algo = envelopeAlgo(name)
        for (const row of this.db.getAllIdentityRaw()) {
          if (row.encryption_algo !== algo) continue
          // A row the current DEK does not open is unreadable already; it is left as it is.
          const plaintext = openWithDek(row.value, dek!)
          if (plaintext) this.db.setIdentityRaw(row.purpose, sealWithDek(plaintext, nextDek!), algo, null, null)
        }
      }
      this.writeEnvelopeSlots(name, next)
      return { replaced, rekeyed, dek: nextDek }
    })
    // Only after the commit: until then the DEK held here is the file's.
    if (result.dek) this.cacheDek(name, result.dek)
    return { replaced: result.replaced, rekeyed: result.rekeyed }
  }

  /**
   * D12 recipient adoption: re-wrap an unlocked envelope's DEK to a new
   * owner/runtime pair, replacing all previous key slots (they belonged to
   * the sender). Password slots are PRESERVED — envelopes are multi-route by
   * design: the DEK is unchanged, so after adoption the file opens silently
   * via local keys AND the same share password keeps working (including for
   * re-sharing). A password slot only disappears via the explicit
   * share-password remove/change controls.
   */
  adoptEnvelope(name: EnvelopeName, recipients: EnvelopeRecipients): void {
    const dek = this.dekFor(name)
    if (!dek) throw new Error(`Envelope "${name}" is not unlocked`)
    const passwordSlots = (this.readEnvelopeSlots(name) ?? []).filter((s) => s.type === 'password')
    this.writeEnvelopeSlots(name, [
      ...passwordSlots,
      createKeySlot(dek, name, 'owner', recipients.ownerDid, recipients.ownerEncPublicKey),
      createKeySlot(dek, name, 'runtime', recipients.runtimeDid, recipients.runtimeEncPublicKey)
    ])
  }

  /**
   * Forget a cached DEK whose descriptor row was deleted out-of-band (claim
   * wipes crypto:envelope:identity directly). A dangling DEK would let
   * generateIdentityKeys seal fresh keys under a descriptor that no longer
   * exists — unrecoverable.
   */
  clearCachedEnvelopeDek(name: EnvelopeName): void {
    this.envelopeDeks.delete(name)
  }

  /**
   * D11 claim hygiene: a credentials envelope that cannot be opened on this
   * machine is kept while any route to its DEK survives — a password slot
   * always counts (it opens the envelope regardless of sealed-row count, and
   * password slots only ever disappear via the explicit share-password
   * remove/change controls). Only a password-less envelope whose key slots
   * are all foreign is cryptographically dead here: leaving its descriptor
   * would make every credential written after a claim stay plaintext forever
   * (no DEK → setIdentity falls back to plain). Drop it and its unreadable
   * rows so a fresh envelope can be provisioned. Returns true when dropped.
   */
  dropDeadCredentialsEnvelope(): boolean {
    const dead = this.deadCredentials()
    if (!dead) return false
    this.db.scrubbed(() => {
      for (const purpose of dead) this.db.deleteIdentity(purpose)
      this.db.deleteIdentity(ENVELOPE_PURPOSE_PREFIX + 'credentials')
    })
    return true
  }

  /** The credentials in an envelope that is dead here (dropDeadCredentialsEnvelope). Null when it is absent or can still be opened. */
  deadCredentials(): string[] | null {
    if (this.dekFor('credentials')) return null // unlocked/adopted
    const slots = this.readEnvelopeSlots('credentials')
    if (!slots) return null // absent
    if (slots.some((s) => s.type === 'password')) return null // recoverable via password
    const algo = envelopeAlgo('credentials')
    return this.db.getAllIdentityRaw().filter((r) => r.encryption_algo === algo).map((r) => r.purpose)
  }

  /**
   * Migration (spec §8): seal existing plain rows under their covering
   * envelope's DEK. Only touches plain rows whose envelope is unlocked;
   * password-encrypted (aes-256-gcm) rows are left for conversion on unlock.
   * Returns the number of rows sealed.
   */
  sealPlainRowsIntoEnvelopes(): number {
    const toSeal: Array<{ purpose: string; value: Buffer; envelope: EnvelopeName; dek: Buffer }> = []
    for (const row of this.db.getAllIdentityRaw()) {
      if (row.encryption_algo !== 'plain') continue
      const envelope = envelopeForPurpose(row.purpose)
      if (!envelope) continue
      const dek = this.dekFor(envelope)
      if (dek) toSeal.push({ purpose: row.purpose, value: row.value, envelope, dek })
    }
    if (toSeal.length === 0) return 0
    this.db.scrubbed(() => {
      for (const { purpose, value, envelope, dek } of toSeal) {
        this.db.setIdentityRaw(purpose, sealWithDek(value, dek), envelopeAlgo(envelope), null, null)
      }
    })
    return toSeal.length
  }

  /** True if any plain row is covered by an envelope — i.e. migration has work to do. */
  hasUnsealedSecrets(): boolean {
    return this.db
      .getAllIdentityRaw()
      .some((row) => row.encryption_algo === 'plain' && envelopeForPurpose(row.purpose) !== null)
  }

  getDid(): string | null {
    return this.db.getMeta('adf_did')
  }

  /** Prior agent DIDs, oldest first. Appended on rotation/claim/reset; never rewritten. */
  getDidHistory(): string[] {
    const raw = this.db.getMeta('adf_did_history')
    if (!raw) return []
    try {
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed.filter((d) => typeof d === 'string' && d) : []
    } catch {
      return []
    }
  }

  /**
   * Record a DID that is about to be replaced or cleared, so lineage references
   * to it stay resolvable (read-time cascade; child files are never rewritten).
   */
  private appendDidHistory(oldDid: string): void {
    if (!oldDid) return
    const history = this.getDidHistory()
    if (history.includes(oldDid)) return
    history.push(oldDid)
    this.db.setMeta('adf_did_history', JSON.stringify(history), 'readonly')
  }

  /**
   * Replace the DID history wholesale. Only for flows that mint a NEW lineage
   * node from a byte copy (clone): the copy inherits the source's history and
   * generateIdentityKeys then appends the source's live DID — leaving the
   * clone claiming the source's past. Rotation/claim/reset must keep using
   * the append path.
   */
  resetDidHistory(history: string[] = []): void {
    if (history.length === 0) {
      this.db.deleteMeta('adf_did_history')
      return
    }
    this.db.setMeta('adf_did_history', JSON.stringify(history), 'readonly')
  }

  /**
   * Generate Ed25519 key pair + DID for an ADF that doesn't have one.
   * If a password is active, the new keys are encrypted with the given derivedKey.
   *
   * `adopt` stores a keypair minted earlier (an identity draft from the create
   * screen) instead of a fresh one. The rows, sealing, and adf_did are exactly
   * what a fresh mint writes. The pair is checked first: the public key must
   * be the Ed25519 public half of the private key.
   */
  generateIdentityKeys(
    derivedKey: Buffer | null,
    adopt?: { privateKey: Buffer; publicKey: Buffer }
  ): { did: string } {
    if (adopt) assertEd25519Pair(adopt.privateKey, adopt.publicKey)
    const keyPair = adopt ?? generateEd25519KeyPair()
    const rawPubKey = extractRawPublicKey(keyPair.publicKey)
    const did = publicKeyToDid(rawPubKey)

    const identityDek = this.dekFor('identity')
    if (identityDek) {
      // Envelope-provisioned file: private key sealed, public key plain (D6).
      this.db.setIdentityRaw('crypto:signing:private_key', sealWithDek(keyPair.privateKey, identityDek), envelopeAlgo('identity'), null, null)
      this.db.setIdentityRaw('crypto:signing:public_key', keyPair.publicKey, 'plain', null, null)
    } else if (derivedKey) {
      const kdfParamsJson = this.db.getIdentity('crypto:kdf:params')
      const { ciphertext: privCt, iv: privIv } = encrypt(keyPair.privateKey, derivedKey)
      this.db.setIdentityRaw(
        'crypto:signing:private_key', privCt, 'aes-256-gcm', privIv, kdfParamsJson
      )
      const { ciphertext: pubCt, iv: pubIv } = encrypt(keyPair.publicKey, derivedKey)
      this.db.setIdentityRaw(
        'crypto:signing:public_key', pubCt, 'aes-256-gcm', pubIv, kdfParamsJson
      )
    } else {
      this.db.setIdentityRaw('crypto:signing:private_key', keyPair.privateKey, 'plain', null, null)
      this.db.setIdentityRaw('crypto:signing:public_key', keyPair.publicKey, 'plain', null, null)
    }

    const previousDid = this.db.getMeta('adf_did')
    if (previousDid && previousDid !== did) this.appendDidHistory(previousDid)
    // readonly: identity keys must not be agent-writable via sys_set_meta.
    // Runtime writes bypass tool-layer protection, so reset/re-provision still work.
    this.db.setMeta('adf_did', did, 'readonly')
    return { did }
  }

  /**
   * Get the raw Ed25519 signing key buffers (private PKCS8 DER + public SPKI DER).
   * Handles decryption if the keystore is password-protected.
   * Returns null if keys don't exist or can't be decrypted.
   */
  getSigningKeys(derivedKey: Buffer | null): { privateKey: Buffer; publicKey: Buffer } | null {
    const privRow = this.db.getIdentityRaw('crypto:signing:private_key')
    const pubRow = this.db.getIdentityRaw('crypto:signing:public_key')
    if (!privRow || !pubRow) return null

    try {
      let privateKey: Buffer
      let publicKey: Buffer

      if (privRow.encryption_algo === 'plain') {
        privateKey = privRow.value
      } else if (envelopeFromAlgo(privRow.encryption_algo)) {
        const dek = this.dekFor('identity')
        if (!dek) return null
        const opened = openWithDek(privRow.value, dek)
        if (!opened) return null
        privateKey = opened
      } else {
        if (!derivedKey || !privRow.salt) return null
        privateKey = decrypt(privRow.value, derivedKey, privRow.salt)
      }

      if (pubRow.encryption_algo === 'plain') {
        publicKey = pubRow.value
      } else {
        if (!derivedKey || !pubRow.salt) return null
        publicKey = decrypt(pubRow.value, derivedKey, pubRow.salt)
      }

      return { privateKey, publicKey }
    } catch {
      return null
    }
  }

  wipeAllIdentity(): void {
    const previousDid = this.db.getMeta('adf_did')
    if (previousDid) this.appendDidHistory(previousDid)
    this.db.deleteAllIdentity()
    this.envelopeDeks.clear() // descriptors are gone; cached DEKs are dangling
    this.db.setMeta('adf_did', '', 'readonly')
  }

  // ===========================================================================
  // Agent Config
  // ===========================================================================
  // Meta
  // ===========================================================================

  getMeta(key: string): string | null {
    return this.db.getMeta(key)
  }

  setMeta(key: string, value: string, protection?: MetaProtectionLevel): void {
    this.db.setMeta(key, value, protection)
  }

  /** Atomically add `delta` to a numeric meta value (creates the key at `delta`).
   *  Returns the new value, or null when the stored value isn't numeric. */
  incrementMeta(key: string, delta: number, protection?: MetaProtectionLevel): string | null {
    return this.db.incrementMeta(key, delta, protection)
  }

  deleteMeta(key: string): boolean {
    return this.db.deleteMeta(key)
  }

  getAllMeta(): Array<{ key: string; value: string; protection: MetaProtectionLevel }> {
    return this.db.getAllMeta()
  }

  getMetaProtection(key: string): MetaProtectionLevel | null {
    return this.db.getMetaProtection(key)
  }

  setMetaProtection(key: string, protection: MetaProtectionLevel): boolean {
    return this.db.setMetaProtection(key, protection)
  }

  // ===========================================================================
  // Agent Config
  // ===========================================================================

  getAgentConfig(): AgentConfig {
    return this.db.getConfig()
  }

  /** Config writes through this file's connection so far (AdfDatabase.configWriteCount); no SQLite read. */
  configWriteCount(): number {
    return this.db.configWriteCount()
  }

  /** Commits by other connections to this file (AdfDatabase.dataVersion); no table read. */
  dataVersion(): number {
    return this.db.dataVersion()
  }

  setAgentConfig(config: AgentConfig): void {
    let previous: AgentConfig | null = null
    try { previous = this.db.getConfig() } catch { previous = null }
    this.db.setConfig(config)
    // Caches live on the root — invalidating them on a view would only shadow.
    const root = this.getRoot()
    root._loggingConfigCache = null
    root._auditConfigCache = null
    root._agentIdCache = config.id || null
    // Only the NAMES of the changed top-level keys go on the wire — config
    // values can hold secrets (provider keys, adapter tokens) and must never
    // leak to taps or external /events subscribers.
    this.emitUmbilical('config.changed', {
      updated_at: Date.now(),
      changed_keys: AdfWorkspace.changedConfigKeys(previous, config),
    })
  }

  /** Shallow per-top-level-key JSON diff. Cheap and good enough for observability. */
  private static changedConfigKeys(previous: AgentConfig | null, next: AgentConfig): string[] {
    if (!previous) return Object.keys(next)
    const keys = new Set([...Object.keys(previous), ...Object.keys(next)])
    const changed: string[] = []
    for (const key of keys) {
      const a = (previous as unknown as Record<string, unknown>)[key]
      const b = (next as unknown as Record<string, unknown>)[key]
      if (JSON.stringify(a) !== JSON.stringify(b)) changed.push(key)
    }
    return changed
  }

  /**
   * The agent id this workspace belongs to, for stamping umbilical provenance.
   * Many workspace emits fire from IPC/HTTP/mesh callbacks that have no
   * `withSource` async scope, so the async-local agent id is null there and the
   * event would be dropped by the per-agent bus. Reading config.id here stamps
   * it explicitly. Cached because the id is stable for a workspace instance;
   * invalidated on setAgentConfig. Never throws (teardown-safe).
   */
  private _agentIdCache: string | null = null
  private ownAgentId(): string | undefined {
    if (this._agentIdCache) return this._agentIdCache
    try {
      const id = this.db.getConfig().id
      if (id) this.getRoot()._agentIdCache = id
      return id || undefined
    } catch {
      return undefined
    }
  }

  /** Emit an umbilical event from a workspace choke point. Never throws. */
  private emitUmbilical(eventType: string, payload: Record<string, unknown>): void {
    if (this.heldEvents) { this.heldEvents.push(() => this.emitUmbilical(eventType, payload)); return }
    try {
      // A forLoop() view stamps its loop: owner actions (clear, compact,
      // loop delete) run with no loop in the async context.
      const loop = this.boundLoop && this.boundLoop !== MAIN_LOOP ? { loop: this.boundLoop } : {}
      emitUmbilicalEvent({ event_type: eventType, agentId: this.ownAgentId(), ...loop, payload })
    } catch { /* emit is best-effort */ }
  }

  // ===========================================================================
  // Loop
  // ===========================================================================

  getLoop(): LoopEntryRow[] {
    return this.db.getLoopEntries(this.boundLoop)
  }

  getLoopMessages(): LLMMessage[] {
    return this.db.getLoopMessages(this.boundLoop)
  }

  getLoopPaginated(limit: number, offset?: number): LoopEntryRow[] {
    return this.db.getLoopEntries(this.boundLoop, limit, offset)
  }

  getLoopTail(limit: number): LoopEntryRow[] {
    return this.db.getLoopEntriesTail(this.boundLoop, limit)
  }

  /** Keyset pagination: entries immediately preceding `beforeSeq`, ascending. */
  getLoopBefore(beforeSeq: number, limit: number): LoopEntryRow[] {
    return this.db.getLoopEntriesBefore(this.boundLoop, beforeSeq, limit)
  }

  getLoopCountBefore(beforeSeq: number): number {
    return this.db.getLoopCountBefore(this.boundLoop, beforeSeq)
  }

  appendToLoop(role: 'user' | 'assistant', content: ContentBlock[], model?: string, tokens?: LoopTokenUsage, createdAt?: number): number {
    return this.db.appendLoopEntry(this.boundLoop, role, content, model, tokens, createdAt)
  }

  /** Min/max seq over loop entries WITHOUT assuming array order: once an
   *  ord'd compaction summary exists, getLoopEntries() is in display order
   *  (COALESCE(ord, seq)) — the summary sorts first but carries the highest
   *  seq, so first/last-element ranges would invert. No spread — loops can
   *  hold tens of thousands of rows. */
  private static seqRange(entries: Array<{ seq: number }>): { min: number; max: number } {
    let min = entries[0].seq
    let max = entries[0].seq
    for (const e of entries) {
      if (e.seq < min) min = e.seq
      if (e.seq > max) max = e.seq
    }
    return { min, max }
  }

  /**
   * Per-.adf-file mutex for destructive loop ops (clear/replace/compact/slice).
   * Keyed by canonical path, not by instance, so the foreground workspace and a
   * background agent holding the same file share one chain.
   *
   * Without it two ops interleave across their awaits (backup, compression) and
   * the loser silently corrupts the winner's result — e.g. a clear landing
   * between compactLoop's read and its delete leaves deleteLoopBySeqs matching
   * nothing, so compaction reports success while the preserved tail is gone.
   * Serializing END TO END (backup → archive → commit → .bak removal) also
   * gives each op exclusive use of the shared `<file>.bak` path.
   */
  private static destructiveLoopChains = new Map<string, Promise<unknown>>()

  private runExclusiveLoopOp<T>(fn: () => Promise<T>): Promise<T> {
    const key = AdfDatabase.canonicalPathKey(this.filePath)
    const previous = AdfWorkspace.destructiveLoopChains.get(key) ?? Promise.resolve()
    // `.then(fn, fn)`: a failed predecessor must not cancel the queue.
    const run = previous.then(fn, fn)
    const chain = run.then(() => undefined, () => undefined)
    AdfWorkspace.destructiveLoopChains.set(key, chain)
    void chain.then(() => {
      // Drop the entry once this op is the tail — keeps the map from growing
      // one permanent promise per file ever cleared.
      if (AdfWorkspace.destructiveLoopChains.get(key) === chain) {
        AdfWorkspace.destructiveLoopChains.delete(key)
      }
    })
    return run
  }

  /** Recompress attempts before giving up on the off-transaction fast path. */
  private static readonly MAX_ARCHIVE_ATTEMPTS = 3

  /** Run a caller-supplied post-commit hook synchronously; never let it turn a
   *  committed op into a failed one. */
  private runAfterCommit(afterCommit?: () => void): void {
    if (!afterCommit) return
    try { afterCommit() } catch (error) {
      console.error('[AdfWorkspace] loop onCommitted hook threw:', error)
    }
  }

  /**
   * Read the rows a destructive loop op archives, brotli-compress them OUTSIDE
   * any transaction, then commit. Compressing a full transcript is multi-second
   * CPU; doing it inside db.transaction() holds the write lock for that whole
   * time.
   *
   * The await yields the event loop, so the loop table can change between the
   * read and the commit. The consistency check is therefore the FIRST statement
   * INSIDE the transaction — comparing AdfDatabase's monotonic loop revision
   * against the value captured before the read — so there is no microtask gap
   * between "verified unchanged" and "committed" for anything to slip into. A
   * revision (rather than a rowCount:maxSeq fingerprint) is what makes
   * replaceLoop's delete + reinsert of identical seqs with different content
   * visible.
   *
   * The check is (per-loop revision, global epoch) as a PAIR. The per-loop half
   * lets concurrent loops compact without aborting each other; the epoch half
   * catches a cross-loop wipe, which leaves this loop's own counter untouched
   * and would otherwise let the summary commit into an emptied table.
   *
   * A mismatch re-reads and recompresses, capped at MAX_ARCHIVE_ATTEMPTS: an
   * agent appending every 1–3s could otherwise starve the loop forever and hang
   * the renderer's Clear button. After the cap the op falls back to compressing
   * synchronously inside the transaction — slower, blocking, but correct by
   * construction because nothing can run between the read and the commit.
   *
   * When supplied, `backupReady` allows archive preparation to overlap the
   * pre-destructive backup. The transaction always waits for it. Retake the
   * snapshot if another connection wrote while the backup was in progress.
   *
   * `afterCommit` runs synchronously in the same tick as the successful commit
   * — no await between COMMIT and the hook — so callers can reset in-memory
   * session state without a dispatched turn landing in between.
   */
  private async runLoopMutation<C, R>(
    read: () => { entries: LoopEntryRow[]; ctx: C },
    compress: boolean,
    commit: (payload: { entries: LoopEntryRow[]; ctx: C; archive: LoopArchive }) => R,
    { afterCommit, backupReady }: { afterCommit?: () => void; backupReady?: Promise<void> } = {},
  ): Promise<R> {
    if (!compress) {
      if (backupReady) await backupReady
      const result = this.db.transaction(() => commit({ ...read(), archive: null }))
      this.runAfterCommit(afterCommit)
      return result
    }

    for (let attempt = 1; attempt <= AdfWorkspace.MAX_ARCHIVE_ATTEMPTS; attempt++) {
      const revision = this.db.getLoopRevision(this.boundLoop)
      const epoch = this.db.getLoopEpoch()
      const externalVersion = backupReady ? this.db.dataVersion() : undefined
      let snapshot: ReturnType<typeof read>
      try {
        snapshot = read()
      } catch (error) {
        // A speculative read can fail before we would have tried it in the
        // serial path. Repeat after the backup at that original boundary.
        if (!backupReady || attempt !== 1) throw error
        await backupReady
        continue
      }
      const { entries, ctx } = snapshot
      let archive: LoopArchive = null
      if (entries.length > 0) {
        const json = JSON.stringify(entries)
        // Cap concurrent pool jobs (A3) — release in finally so a compress
        // throw can't leak a permit and deadlock the fleet.
        await acquireCompressSlot()
        try {
          const data = await brotliCompressAsync(Buffer.from(json, 'utf-8'), BROTLI_ARCHIVE_OPTS)
          archive = { json, data }
        } finally {
          releaseCompressSlot()
        }
      }
      if (backupReady) await backupReady
      try {
        const commitPrepared = () => {
          if (this.db.getLoopRevision(this.boundLoop) !== revision || this.db.getLoopEpoch() !== epoch ||
            (externalVersion !== undefined && this.db.dataVersion() !== externalVersion)) throw LOOP_REVISION_CHANGED
          return commit({ entries, ctx, archive })
        }
        const result = backupReady ? this.db.immediateTransaction(commitPrepared) : this.db.transaction(commitPrepared)
        this.runAfterCommit(afterCommit)
        return result
      } catch (error) {
        if (error !== LOOP_REVISION_CHANGED) throw error
      }
    }

    console.warn(
      `[AdfWorkspace] loop changed under ${AdfWorkspace.MAX_ARCHIVE_ATTEMPTS} archive attempts; ` +
      `compressing inside the transaction (blocking fallback)`
    )
    const result = this.db.transaction(() => {
      const { entries, ctx } = read()
      let archive: LoopArchive = null
      if (entries.length > 0) {
        const json = JSON.stringify(entries)
        archive = { json, data: brotliCompressSync(Buffer.from(json, 'utf-8'), BROTLI_ARCHIVE_OPTS) }
      }
      return commit({ entries, ctx, archive })
    })
    this.runAfterCommit(afterCommit)
    return result
  }

  /** Insert the audit row for a set of archived loop entries. */
  private insertLoopAudit(entries: LoopEntryRow[], archive: { json: string; data: Buffer }): void {
    const range = AdfWorkspace.seqRange(entries)
    // Provenance: `loop:<name>` (adf_audit.source is free text — no schema change).
    this.db.insertAudit(`loop:${this.boundLoop}`, {
      startSeq: range.min,
      endSeq: range.max,
      entryCount: entries.length,
      sizeBytes: archive.json.length,
      data: archive.data
    })
  }

  /**
   * Wipe the loop table (audited when loop audit is on).
   *
   * `onCommitted` runs synchronously in the commit's tick — callers that must
   * also reset in-memory session state (Studio clear, runtime API, mesh) pass
   * it there instead of awaiting this call, so a dispatched turn cannot land
   * between the table wipe and the session reset.
   *
   * `forceAudit` archives the stream to `adf_audit` under `loop:<name>` even
   * when loop auditing is off. Used by loop deletion, where the wipe is
   * permanent and unrecoverable: an ordinary clear can be reconstructed from
   * the stream's future, a deleted loop has none. Returns how many entries
   * were archived (0 when nothing was, including audit-off clears).
   */
  async clearLoop(opts?: { onCommitted?: () => void; forceAudit?: boolean }): Promise<{ archivedEntries: number }> {
    let archivedEntries = 0
    await this.runExclusiveLoopOp(async () => {
      try { await this.db.backupBeforeDestructive() } catch { /* best-effort */ }
      try {
        const auditLoop = this.getAuditConfig().loop || opts?.forceAudit === true
        await this.runLoopMutation<null, void>(
          () => ({ entries: auditLoop ? this.db.getLoopEntries(this.boundLoop) : [], ctx: null }),
          auditLoop,
          ({ entries, archive }) => {
            if (archive) {
              this.insertLoopAudit(entries, archive)
              archivedEntries = entries.length
            }
            this.db.clearLoop(this.boundLoop)
            // Same transaction as the wipe: a baseline measured against rows
            // that no longer exist must not outlive them (it would show the
            // pre-clear size on reload and re-trigger compaction on an empty
            // loop). The executor rewrites it once it has a new estimate.
            this.db.deleteMeta(this.contextBaselineKey())
          },
          { afterCommit: opts?.onCommitted }
        )
        await AdfDatabase.removeBackup(this.filePath)
      } catch (error) {
        console.error(`[AdfWorkspace] clearLoop failed. Backup preserved at: ${this.filePath}.bak`)
        throw error
      }
    })
    this.emitUmbilical('loop.cleared', { method: 'clear' })
    return { archivedEntries }
  }

  /**
   * Atomically replace the loop table contents (e.g. after stripping
   * provider-incompatible blocks from history). Backs up first and audits the
   * prior state when loop audit is enabled — same policy as clearLoop.
   * Entries carrying an explicit `seq` keep it (seq stability across rebuilds);
   * dropped entries leave gaps — their content lives in the audit blob.
   *
   * Scoped to THIS loop's stream, not the whole table: the only caller rebuilds
   * exactly the rows it just read from getLoop(). Sibling streams are untouched,
   * so this bumps one revision rather than the cross-loop epoch.
   */
  async replaceLoop(entries: Array<{ role: 'user' | 'assistant'; content: ContentBlock[]; model?: string; tokens?: LoopTokenUsage; created_at?: number; seq?: number; ord?: number }>): Promise<void> {
    await this.runExclusiveLoopOp(async () => {
      try { await this.db.backupBeforeDestructive() } catch { /* best-effort */ }
      try {
        const auditLoop = this.getAuditConfig().loop
        await this.runLoopMutation<null, void>(
          () => ({ entries: auditLoop ? this.db.getLoopEntries(this.boundLoop) : [], ctx: null }),
          auditLoop,
          ({ entries: prior, archive }) => {
            if (archive) this.insertLoopAudit(prior, archive)
            this.db.clearLoop(this.boundLoop)
            for (const e of entries) {
              this.db.appendLoopEntry(this.boundLoop, e.role, e.content, e.model, e.tokens, e.created_at, { seq: e.seq, ord: e.ord })
            }
          }
        )
        await AdfDatabase.removeBackup(this.filePath)
      } catch (error) {
        console.error(`[AdfWorkspace] replaceLoop failed. Backup preserved at: ${this.filePath}.bak`)
        throw error
      }
    })
    this.emitUmbilical('loop.cleared', { method: 'replace' })
  }

  /**
   * Compact the loop while keeping the preserved tail rows physically in
   * place: archive+delete only the rows NOT in `preservedSeqs`, then insert
   * the summary with `ord = min(preserved ordering keys) - 1` so it sorts
   * before the tail. Deriving the slot from the preserved rows' actual keys
   * (COALESCE(ord, seq)) keeps it collision-free even if the tail contains a
   * prior ord'd summary. With no tail, ord stays NULL.
   *
   * Throws when any preserved seq no longer exists in the loop (e.g. an
   * external clear raced this call) — the caller must fall back to a path
   * that can re-create the tail from memory, otherwise those rows would be
   * silently dropped.
   *
   * `opts.requireSeq` is the newest row the caller's summary was built from.
   * When it is no longer in the loop, another compaction (or a clear) already
   * archived the range this summary describes; the call throws
   * LoopCompactionSupersededError and touches nothing. The check runs inside
   * the exclusive chain and the mutation's revision-guarded read, so there is
   * no window between "verified present" and "archived" for a concurrent
   * compaction to slip into. Without it two forceCompact calls racing on one
   * loop let the loser archive the winner's summary plus every row written
   * after it (aom 2026-09-03: audit 841 = summary + 7 rows of fresh work).
   * A row newer than `requireSeq` is never archived: the summary did not
   * cover it. Rows appended while this call awaits its I/O (a timer or
   * loop_send written into the stream from outside the turn) survive after
   * the summary.
   * One transaction; same backup/audit policy and umbilical event as clearLoop.
   */
  async compactLoop(
    preservedSeqs: number[],
    summary: { content: ContentBlock[]; model?: string; tokens?: LoopTokenUsage; createdAt?: number },
    opts?: { requireSeq?: number }
  ): Promise<void> {
    await this.runExclusiveLoopOp(async () => {
      // A3: skip the whole-file backup for a SIDE-loop compaction. A compaction
      // deletes ≤1 of N streams and is itself recoverable from the audit blob
      // (insertLoopAudit below); a ~25MB whole-file snapshot per side-loop
      // compaction is the dominant cost at fleet scale (amplified by C2's q5,
      // which makes the backup, not the compress, the bottleneck). Main-stream
      // compaction, clearLoop, replaceLoop, and loop deletion keep the backup.
      let auditLoop = this.getAuditConfig().loop
      let backupMade = false
      const backupReady = this.boundLoop === MAIN_LOOP ? (async () => {
        try {
          await this.db.backupBeforeDestructive()
          backupMade = true
        } catch { /* best-effort */ }
        // Honor policy changes during the backup as before. When auditing
        // was enabled at entry we can already be preparing the archive.
        auditLoop = this.getAuditConfig().loop
      })() : undefined
      try {
        if (backupReady && !auditLoop) await backupReady
        const preserved = new Set(preservedSeqs)
        await this.runLoopMutation<LoopEntryRow[], void>(
          () => {
            const entries = this.db.getLoopEntries(this.boundLoop)
            const requireSeq = opts?.requireSeq
            if (requireSeq !== undefined && !entries.some(e => e.seq === requireSeq)) {
              throw new LoopCompactionSupersededError(requireSeq)
            }
            const rows = entries.filter(e => preserved.has(e.seq))
            if (rows.length !== preserved.size) {
              throw new Error(
                `compactLoop: ${preserved.size - rows.length} preserved seq(s) missing from the loop`
              )
            }
            const kept = (e: LoopEntryRow) => preserved.has(e.seq) || (requireSeq !== undefined && e.seq > requireSeq)
            return { entries: entries.filter(e => !kept(e)), ctx: entries.filter(kept) }
          },
          auditLoop,
          ({ entries: archived, ctx: keptRows, archive }) => {
            if (archive && auditLoop) this.insertLoopAudit(archived, archive)
            this.db.deleteLoopBySeqs(this.boundLoop, archived.map(e => e.seq))
            let ord: number | undefined
            if (keptRows.length > 0) {
              ord = keptRows.reduce((min, e) => Math.min(min, e.ord ?? e.seq), Number.POSITIVE_INFINITY) - 1
            }
            this.db.appendLoopEntry(this.boundLoop, 'user', summary.content, summary.model, summary.tokens, summary.createdAt, { ord })
          },
          { backupReady },
        )
        // Only touch the shared .bak if we created one — never delete residue a
        // prior (crashed) op in this file's exclusive chain left for recovery.
        if (backupMade) await AdfDatabase.removeBackup(this.filePath)
      } catch (error) {
        // A read/compression failure can arrive before the backup finishes.
        // Keep the per-file queue until this operation is done using .bak.
        if (backupReady) await backupReady
        // A superseded compaction is a clean refusal, not a failure — nothing
        // was touched and there is no backup to point at.
        if (error instanceof LoopCompactionSupersededError) {
          if (backupMade) await AdfDatabase.removeBackup(this.filePath)
        } else {
          console.error(`[AdfWorkspace] compactLoop failed. Backup preserved at: ${this.filePath}.bak`)
        }
        throw error
      }
    })
    this.emitUmbilical('loop.cleared', { method: 'compact' })
  }

  getLoopCount(): number {
    return this.db.getLoopCount(this.boundLoop)
  }

  getLoopUsageRows(): ReturnType<AdfDatabase['getLoopUsageRows']> {
    return this.db.getLoopUsageRows(this.boundLoop)
  }

  /** True when the row with this seq is still in the loop. */
  hasLoopSeq(seq: number): boolean {
    return this.db.hasLoopSeq(this.boundLoop, seq)
  }

  /** Billing figures of the newest assistant row — see AdfDatabase.getLastAssistantTokens.
   *  Context-fullness readers use getContextBaseline() and fall back here only
   *  for files written before the baseline existed. */
  getLastAssistantTokens(): LoopTokenUsage | undefined {
    return this.db.getLastAssistantTokens(this.boundLoop)
  }

  /** Every assistant row's usage record in loop order — see AdfDatabase.getAssistantTokenRows. */
  getAssistantTokenRows(): ReturnType<AdfDatabase['getAssistantTokenRows']> {
    return this.db.getAssistantTokenRows(this.boundLoop)
  }

  /** Meta key of this loop's context baseline: bare for main, `:<loop>`-suffixed
   *  for side loops (one baseline per cognition stream). */
  private contextBaselineKey(): string {
    return this.boundLoop === MAIN_LOOP
      ? CONTEXT_BASELINE_META_KEY
      : `${CONTEXT_BASELINE_META_KEY}:${this.boundLoop}`
  }

  /**
   * The persisted context baseline for this loop, or undefined when none was
   * ever written (file predates the key, or the loop was wiped and no turn has
   * run since). See ContextBaseline for what the number means.
   */
  getContextBaseline(): ContextBaseline | undefined {
    const raw = this.db.getMeta(this.contextBaselineKey())
    if (!raw) return undefined
    try {
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object') return undefined
      const p = parsed as Partial<ContextBaseline>
      if (typeof p.tokens !== 'number' || !Number.isFinite(p.tokens)) return undefined
      return {
        tokens: Math.max(0, Math.round(p.tokens)),
        estimated: p.estimated === true,
        updated_at: typeof p.updated_at === 'number' ? p.updated_at : 0
      }
    } catch {
      return undefined
    }
  }

  /**
   * Record the expected size of this loop's next request. `estimated: false`
   * is the API-reported input+output of a just-completed call; `estimated:
   * true` is the executor's char-based estimate after a compaction or clear.
   * Stored `readonly` so sys_set_meta cannot forge it (runtime writes bypass
   * tool-layer protection).
   */
  setContextBaseline(tokens: number, estimated: boolean): ContextBaseline {
    const baseline: ContextBaseline = {
      tokens: Math.max(0, Math.round(Number.isFinite(tokens) ? tokens : 0)),
      estimated,
      updated_at: Date.now()
    }
    this.db.setMeta(this.contextBaselineKey(), JSON.stringify(baseline), 'readonly')
    return baseline
  }

  /** Forget the baseline (the loop was wiped; nothing measured remains). */
  clearContextBaseline(): void {
    this.db.deleteMeta(this.contextBaselineKey())
  }

  /**
   * Resolve Python-style slice indices against the loop's CURRENT display
   * order. Boundaries are ordering-key values (COALESCE(ord, seq)) so a
   * positional slice resolves an ord'd summary at its display position, not
   * its seq. Returns null when the slice selects nothing.
   *
   * Called from inside runLoopMutation's `read` so the range is derived from
   * the same table state the transaction commits against — resolving it before
   * the backup/compression awaits would delete a window that has since shifted.
   */
  private resolveLoopSliceRange(start?: number, end?: number): { minKey: number; maxKey: number } | null {
    const rows = this.db.getLoopSeqs(this.boundLoop)
    const len = rows.length
    if (len === 0) return null

    let resolvedStart = start ?? 0
    let resolvedEnd = end ?? len

    if (resolvedStart < 0) resolvedStart = Math.max(0, len + resolvedStart)
    if (resolvedEnd < 0) resolvedEnd = Math.max(0, len + resolvedEnd)
    resolvedStart = Math.min(resolvedStart, len)
    resolvedEnd = Math.min(resolvedEnd, len)

    if (resolvedStart >= resolvedEnd) return null
    return { minKey: rows[resolvedStart].ordKey, maxKey: rows[resolvedEnd - 1].ordKey }
  }

  async clearLoopSlice(start?: number, end?: number): Promise<{ deleted: number; audited: boolean }> {
    return this.runExclusiveLoopOp(async () => {
      if (this.db.getLoopCount(this.boundLoop) === 0) return { deleted: 0, audited: false }

      try { await this.db.backupBeforeDestructive() } catch { /* best-effort */ }
      try {
        const auditLoop = this.getAuditConfig().loop
        const result = await this.runLoopMutation<{ minKey: number; maxKey: number } | null, { deleted: number; audited: boolean }>(
          () => {
            const range = this.resolveLoopSliceRange(start, end)
            if (!range) return { entries: [], ctx: null }
            return {
              entries: auditLoop ? this.db.getLoopEntriesBySeqRange(this.boundLoop, range.minKey, range.maxKey) : [],
              ctx: range
            }
          },
          auditLoop,
          ({ entries, ctx: range, archive }) => {
            if (archive) this.insertLoopAudit(entries, archive)
            // Count the rows actually removed rather than the resolved slice
            // width — the two agree now that the range is resolved inside the
            // commit, but the DELETE's own count stays the source of truth.
            const deleted = range ? this.db.deleteLoopBySeqRange(this.boundLoop, range.minKey, range.maxKey) : 0
            return { deleted, audited: archive !== null }
          }
        )
        await AdfDatabase.removeBackup(this.filePath)
        return result
      } catch (error) {
        console.error(`[AdfWorkspace] clearLoopSlice failed. Backup preserved at: ${this.filePath}.bak`)
        throw error
      }
    })
  }

  // ===========================================================================
  // Audit
  // ===========================================================================

  readAudit(id: number): unknown[] | null {
    const row = this.db.getAuditById(id)
    if (!row) return null
    const buf = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data)
    // Audit blobs come with the file, so an imported .adf's are untrusted.
    assertSafeBrotliRuntime()
    const decompressed = brotliDecompressSync(buf, { maxOutputLength: ARCHIVE_MAX_SNAPSHOT_BYTES })
    return JSON.parse(decompressed.toString('utf-8'))
  }

  listAudits(): Array<{
    id: number; source: string; start_seq: number | null; end_seq: number | null; ref: string | null
    entry_count: number; size_bytes: number; created_at: number
  }> {
    return this.db.listAudits()
  }

  /** adf_audit sources holding this loop's archived stream (pre-v28 main used bare `loop`). */
  private loopAuditSources(): string[] {
    return this.boundLoop === MAIN_LOOP ? [`loop:${MAIN_LOOP}`, 'loop'] : [`loop:${this.boundLoop}`]
  }

  /**
   * Metadata of this loop's archived snapshots (compactions, clears, loop
   * deletion), newest archived rows first. Pre-v28 main used bare `loop`.
   * Read-only; see archived-loop-page.ts for how they are paged.
   */
  listLoopArchiveMeta(): Array<{ id: number; start_seq: number; end_seq: number; size_bytes: number }> {
    const sources = this.boundLoop === MAIN_LOOP ? [`loop:${MAIN_LOOP}`, 'loop'] : [`loop:${this.boundLoop}`]
    return this.db.listLoopAuditMeta(sources)
  }

  /** The compressed blob of one audit row (null when gone). */
  getAuditBlob(id: number): Buffer | null {
    const row = this.db.getAuditById(id)
    if (!row) return null
    return Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data)
  }

  getOldestLoopOrderKey(): { seq: number; key: number } | undefined {
    return this.db.getOldestLoopOrderKey(this.boundLoop)
  }

  listLoopSeqs(): number[] {
    return this.db.listLoopSeqs(this.boundLoop)
  }

  /**
   * Guard against a filter that looks selective but produces no WHERE clause.
   * The DELETE builders ignore fields they do not know and skip falsy values,
   * so `{ source: 'telegram' }` against the outbox would wipe the whole table.
   * An explicitly empty filter ({}) is still allowed — that is the documented
   * "clear the whole inbox" call used by the UI and runtime service.
   */
  private assertFilterSelective(
    filter: Record<string, unknown>,
    supported: readonly string[],
    table: string
  ): void {
    const provided = Object.keys(filter).filter(k => filter[k] !== undefined && filter[k] !== null)
    if (provided.length === 0) return
    const effective = provided.filter(k => supported.includes(k) && Boolean(filter[k]))
    if (effective.length === 0) {
      throw new Error(
        `Refusing to delete every ${table} row: filter [${provided.join(', ')}] matches no supported field ` +
        `(supported: ${supported.join(', ')}) and would produce an unfiltered DELETE.`
      )
    }
  }

  /**
   * Message audit is per-message only (auditMessage at arrival/send): batch
   * deletes no longer write `inbox`/`outbox` audit rows — those sources are
   * legacy-read-only. `audited` is always false, kept for caller shape.
   */
  deleteInboxByFilter(filter: { status?: string; from?: string; source?: string; before?: number; thread_id?: string }): { deleted: number; audited: boolean } {
    this.assertFilterSelective(filter as Record<string, unknown>, ['status', 'from', 'source', 'before', 'thread_id'], 'inbox')
    const deleted = this.db.deleteInboxByFilter(filter)
    if (deleted > 0) this.emitDataChange('inbox')
    return { deleted, audited: false }
  }

  /** Per-message-only audit policy — see deleteInboxByFilter. */
  deleteOutboxByFilter(filter: { status?: string; to?: string; before?: number; thread_id?: string }): { deleted: number; audited: boolean } {
    this.assertFilterSelective(filter as Record<string, unknown>, ['status', 'to', 'before', 'thread_id'], 'outbox')
    const deleted = this.db.deleteOutboxByFilter(filter)
    if (deleted > 0) this.emitDataChange('outbox')
    return { deleted, audited: false }
  }

  /**
   * Audit a single message at ingestion/send time.
   * Stores the full message JSON (with inline attachment data) as a brotli-compressed blob.
   * @param ref The message id, stored in adf_audit.ref for direct lookup.
   */
  auditMessage(source: 'inbox' | 'outbox', messageJson: string, ref?: string): void {
    const audit = this.getAuditConfig()
    if (source === 'inbox' && !audit.inbox) return
    if (source === 'outbox' && !audit.outbox) return

    const compressed = brotliCompressSync(Buffer.from(messageJson, 'utf-8'), BROTLI_ARCHIVE_OPTS)
    this.db.insertAudit(`${source}_message`, {
      ref: ref ?? null,
      entryCount: 1,
      sizeBytes: messageJson.length,
      data: compressed
    })
  }

  private _auditConfigCache: { config: AuditConfig; timestamp: number } | null = null

  /**
   * The audit setting in effect.
   * Cached like the logging config: this is read once per audited message and
   * once per file delete, and each miss re-parses the whole config_json blob.
   * Invalidated by setAgentConfig; the TTL covers direct db.setConfig writes.
   */
  getAuditConfig(): AuditConfig {
    const now = Date.now()
    const cached = this._auditConfigCache
    if (cached && (now - cached.timestamp) < AdfWorkspace.LOGGING_CONFIG_CACHE_MS) return cached.config
    try {
      const audit = effectiveAudit(this.db.getConfig()) ?? AUDIT_OFF
      this.getRoot()._auditConfigCache = { config: audit, timestamp: now }
      return audit
    } catch {
      return AUDIT_OFF
    }
  }

  // ===========================================================================
  // Inbox
  // ===========================================================================

  /** Every message of one status (all statuses when omitted), newest first. */
  getInbox(status?: InboxStatus): InboxMessage[] {
    return this.db.readInboxMessages(status, undefined, true)
  }

  readInbox(status: InboxStatus | undefined, limit: number | undefined, includeOriginal: boolean): InboxMessage[] {
    return this.db.readInboxMessages(status, limit, includeOriginal)
  }

  getInboxMessageById(id: string): InboxMessage | null {
    return this.db.getInboxMessageById(id)
  }

  /**
   * Per-status inbox counts straight from SQL. Callers that only need tallies
   * must use this rather than `getInbox(status).length` — the latter parses
   * every body and every inline base64 attachment to read an array length.
   */
  getInboxCounts(): { unread: number; read: number; archived: number; total: number } {
    return this.db.getInboxCounts()
  }

  /** Unread tallies by sender and by source, plus the oldest arrival time. */
  getUnreadInboxSummary(): {
    bySender: Record<string, number>
    bySource: Record<string, number>
    oldest: number | undefined
  } {
    return this.db.getUnreadInboxSummary()
  }

  hasInboxMessage(source: string, messageId: string): boolean {
    return this.db.hasInboxMessage(source, messageId)
  }

  findInboxMessage(from: string, messageId: string): string | null {
    return this.db.findInboxMessage(from, messageId)
  }

  addToInbox(msg: Omit<InboxMessage, 'id'>): string {
    const id = this.db.addInboxMessage(msg)
    this.emitUmbilical('message.received', {
      message_id: id,
      from: msg.from,
      content_type: msg.content_type ?? null,
      size: msg.content ? Buffer.byteLength(msg.content, 'utf-8') : 0,
    })
    this.emitDataChange('inbox')
    return id
  }

  updateInboxStatus(ids: readonly string[], status: InboxStatus): void {
    if (ids.length === 0) return
    this.db.updateInboxStatus(ids, status)
    this.emitDataChange('inbox')
  }

  archiveAllInbox(): number {
    const archived = this.db.archiveAllInbox()
    if (archived > 0) this.emitDataChange('inbox')
    return archived
  }

  getUnreadCount(): number {
    return this.db.getUnreadInboxCount()
  }

  deleteInboxMessage(id: string): boolean {
    const deleted = this.db.deleteInboxMessage(id)
    if (deleted) this.emitDataChange('inbox')
    return deleted
  }

  // ===========================================================================
  // Outbox
  // ===========================================================================

  getOutbox(status?: OutboxStatus): OutboxMessage[] {
    return this.db.getOutboxMessages(status)
  }

  addToOutbox(msg: Omit<OutboxMessage, 'id'>): string {
    const id = this.db.addOutboxMessage(msg)
    this.emitUmbilical('message.queued', { message_id: id, to: msg.to ?? null })
    this.emitDataChange('outbox')
    return id
  }

  updateOutboxStatus(id: string, status: OutboxStatus, deliveredAt?: number): void {
    this.db.updateOutboxStatus(id, status, deliveredAt)
    this.emitOutboxTerminalStatus(id, status)
    this.emitDataChange('outbox')
  }

  updateOutboxDeliveryFull(id: string, status: OutboxStatus, statusCode: number | null, deliveredAt: number | null): void {
    this.db.updateOutboxDeliveryFull(id, status, statusCode, deliveredAt)
    this.emitOutboxTerminalStatus(id, status, statusCode)
    this.emitDataChange('outbox')
  }

  private emitOutboxTerminalStatus(id: string, status: OutboxStatus, statusCode?: number | null): void {
    if (status !== 'delivered' && status !== 'failed') return
    // Route through emitUmbilical so the workspace agent id is stamped — these
    // fire from delivery callbacks (adapter/mesh) that have no withSource scope.
    this.emitUmbilical(
      status === 'delivered' ? 'message.sent' : 'message.delivery_failed',
      { message_id: id, status_code: statusCode ?? null },
    )
  }

  updateOutboxMeta(id: string, meta: Record<string, unknown>): void {
    this.db.updateOutboxMeta(id, meta)
    this.emitDataChange('outbox')
  }

  findOutboxByPlatformMessageId(messageId: string | number): string | null {
    return this.db.findOutboxByPlatformMessageId(messageId)
  }

  getPendingOutbox(): OutboxMessage[] {
    return this.getOutbox('pending')
  }

  // ===========================================================================
  // Legacy Compatibility
  // ===========================================================================

  readChat(): { version: number; uiLog: any[]; llmMessages: any[] } | null {
    const loopEntries = this.getLoop()
    if (loopEntries.length === 0) return null
    return {
      version: 1,
      uiLog: [],
      llmMessages: loopEntries.map(e => ({ role: e.role, content: e.content_json, created_at: e.created_at }))
    }
  }

  // ===========================================================================
  // Timers
  // ===========================================================================

  getTimers(): Timer[] {
    return this.db.getTimers()
  }

  /**
   * The loop stamp is FORCED from the binding for every SIDE-loop-bound
   * workspace, never taken from the caller — a timer created inside a side loop
   * must wake that loop, and no argument path may let it claim another one
   * (docs/design/agent-loops-mvp.md §2.3, SEC-2: a loop may not manufacture
   * authority for, or an injection into, a stream that is not its own).
   *
   * `loopOverride` is honoured ONLY on a main-bound workspace — main is the
   * membrane-facing loop that already owns every stream, so letting it address
   * a wake at one of its own side loops grants nothing new. That is what makes
   * the reflector pattern configurable at all (main schedules the wake; the
   * loop receives it). An override from a side-loop-bound view is silently
   * ignored, not trusted: the caller-side refusal in `sys_set_timer` is the UX,
   * this is the invariant.
   */
  addTimer(schedule: TimerSchedule, nextWakeAt: number, payload?: string, scope?: string[], lambda?: string, warm?: boolean, locked?: boolean, loopOverride?: string): number {
    // The loop stamp is the AGENT-scope wake target. A system-scope timer runs
    // its lambda under the agent's authority through the single agent-wide
    // handler and wakes no cognition stream, so it carries no stamp — enforced
    // here, the one chokepoint every caller (Studio, sys_set_timer) crosses
    // (review S7). A ['system','agent'] timer keeps its loop for the agent half.
    // For a side loop the stamp is still FORCED to its own name (never the
    // caller-supplied override), so it cannot forge which loop a timer wakes.
    const agentScoped = (scope ?? ['system']).includes('agent')
    const loop = !agentScoped
      ? undefined
      : this.boundLoop === MAIN_LOOP ? (loopOverride ?? MAIN_LOOP) : this.boundLoop
    return this.db.addTimer(schedule, nextWakeAt, payload, scope, lambda, warm, locked, loop)
  }

  advanceTimer(id: number, nextWakeAt: number, runCount: number, lastFiredAt: number): boolean {
    return this.db.advanceTimer(id, nextWakeAt, runCount, lastFiredAt)
  }

  updateTimer(id: number, schedule: TimerSchedule, nextWakeAt: number, payload?: string, scope?: string[], lambda?: string, warm?: boolean, locked?: boolean): boolean {
    return this.db.updateTimer(id, schedule, nextWakeAt, payload, scope, lambda, warm, locked)
  }

  setTimerLoop(id: number, loop: string | null): boolean {
    return this.db.setTimerLoop(id, loop)
  }

  deleteTimer(id: number): boolean {
    return this.db.deleteTimer(id)
  }

  deleteTimers(ids: number[]): number {
    return this.db.deleteTimers(ids)
  }

  /** Active timers whose wake time has passed — the set the evaluator fires. */
  getDueTimers(): Timer[] {
    return this.db.getDueTimers()
  }

  /** Settle a due occurrence; true for exactly one claim per occurrence (AdfDatabase.claimTimer). */
  claimTimer(id: number, expectedNextWakeAt: number, expectedRunCount: number, nextWakeAt: number | null, firedAt: number): boolean {
    return this.db.claimTimer(id, expectedNextWakeAt, expectedRunCount, nextWakeAt, firedAt)
  }

  // ===========================================================================
  // File Operations
  // ===========================================================================

  readFile(relativePath: string): string | null {

    const entry = this.db.readFile(relativePath)
    if (!entry) return null
    return entry.content.toString('utf-8')
  }

  readFileBuffer(relativePath: string): Buffer | null {

    const entry = this.db.readFile(relativePath)
    return entry?.content ?? null
  }

  writeFile(relativePath: string, content: string, protection?: FileProtectionLevel): void {
    this.writeStoredFile(relativePath, Buffer.from(content, 'utf-8'), this.getMimeType(relativePath), protection)
  }

  writeFileBuffer(relativePath: string, content: Buffer, mimeType?: string): void {
    this.writeStoredFile(relativePath, content, mimeType)
  }

  /** A new file gets `protection` (default: defaultProtection); an existing one keeps its own. */
  private writeStoredFile(path: string, content: Buffer, mimeType: string | undefined, protection?: FileProtectionLevel): void {
    refuseOwnerFile(path)
    // getFileMeta reads past the BLOB; created-vs-modified alone is a SELECT 1.
    const meta = this.fileChangeMeta(path)
    const existed = this.onFileChangeCallback ? meta !== null : this.db.fileExists(path)
    const previous = this.diffBase(path, meta, mimeType ?? null)
    this.db.writeFile(path, content, mimeType, protection ?? defaultProtection(path))
    this.emitUmbilical('file.written', { path, bytes: content.length })
    this.emitFileChange(path, existed ? 'modified' : 'created', content, previous, this.fileChangeMeta(path))
  }

  /**
   * Write a file without replacing a different one already at that path.
   * A taken name gets a number before its extension (`report.pdf` →
   * `report-2.pdf`). The same bytes already stored under the name or one of
   * its numbered copies are reused rather than written again, so a re-delivered
   * attachment or a re-uploaded file does not pile up copies.
   * Returns the path the content lives at.
   */
  writeFileBufferUnique(relativePath: string, content: Buffer, mimeType?: string): string {
    for (let n = 1; ; n++) {
      const candidate = numberedPath(relativePath, n)
      const same = this.db.fileContentEquals(candidate, content)
      if (same === null) {
        this.writeFileBuffer(candidate, content, mimeType)
        return candidate
      }
      if (same) return candidate
    }
  }

  /**
   * Write several files as ONE transaction, each guarded by its own
   * precondition: `mustNotExist` (a create), or `baseRevision` (an update over
   * exactly the revision the caller read). Every path, duplicate, byte bound,
   * protection and precondition is checked before the first row changes, and
   * the checks run inside the same IMMEDIATE transaction as the writes, so a
   * concurrent writer on another connection cannot slip in between.
   *
   * Upsert only: no file outside `files` is touched or removed. An existing
   * `read_only` file refuses the whole batch; `no_delete` and every other
   * protection is kept as it is (an update never changes a row's protection).
   * New rows get the same default protection `writeFileBuffer` assigns.
   *
   * Any refusal or a throw during the writes rolls the whole batch back and
   * emits nothing. Only after the commit are the ordinary `file.written` /
   * file-change notifications emitted, in `files` order; a listener that
   * throws then is logged and does not undo the commit.
   */
  writeFilesAtomic(files: ReadonlyArray<AtomicFileWrite>): void {
    validateAtomicBatch(files)
    const applied = this.db.immediateTransaction(() => {
      const plan: Array<{ file: AtomicFileWrite; existed: boolean; previous: Buffer | undefined }> = []
      for (const file of files) {
        const meta = this.db.getFileMeta(file.path)
        if (meta?.protection === 'read_only') {
          throw new AtomicBatchError(`"${file.path}" is read-only.`, 'protected', file.path)
        }
        const current = fileRevision(this, file.path)
        if (file.expect.mustNotExist) {
          const exists = existsAlready(file.path, current, meta?.size ?? null)
          if (exists) throw new AtomicBatchError(staleRevisionMessage(exists), 'stale_revision', file.path, { ...exists })
        } else {
          const stale = current.hash === 'absent'
            ? { resource: file.path, revision: current.revision, baseRevision: file.expect.baseRevision, writer: current.writer, size: null, hash: current.hash }
            : staleRevision(file.path, current, file.expect.baseRevision, meta?.size ?? null)
          if (stale) throw new AtomicBatchError(staleRevisionMessage(stale), 'stale_revision', file.path, { ...stale })
        }
        plan.push({ file, existed: !!meta, previous: this.diffBase(file.path, meta, file.mimeType ?? null) })
      }
      for (const { file } of plan) {
        refuseOwnerFile(file.path)
        this.db.writeFile(file.path, file.content, file.mimeType ?? this.getMimeType(file.path), defaultProtection(file.path))
      }
      return plan
    })
    // After the commit: the ordinary notifications, per file. The index hears
    // of each path before any listener runs (emitFileChange); a listener that
    // throws is logged, cannot undo the commit, and cannot keep the next file
    // from being announced.
    for (const { file, existed, previous } of applied) {
      this.emitUmbilical('file.written', { path: file.path, bytes: file.content.length })
      try {
        this.emitFileChange(file.path, existed ? 'modified' : 'created', file.content, previous, this.fileChangeMeta(file.path))
      } catch (err) {
        console.error('[AdfWorkspace] writeFilesAtomic: a change listener failed after the commit', file.path, err)
      }
    }
  }

  /** Events of the `atomically` call that runs, sent after its commit. */
  private heldEvents: Array<() => void> | null = null

  /**
   * Run `fn` as ONE transaction: a throw undoes every write in it and nothing
   * is announced. The events of its writes follow the commit; a listener that
   * throws then is logged and does not undo it. `fn` must be synchronous.
   */
  atomically<T>(fn: () => T): T {
    if (this.heldEvents) return fn()
    const events: Array<() => void> = []
    this.heldEvents = events
    let result: T
    try {
      result = this.db.immediateTransaction(fn)
    } finally {
      this.heldEvents = null
    }
    for (const emit of events) {
      try { emit() } catch (err) { console.error('[AdfWorkspace] a change listener failed after the commit', err) }
    }
    return result
  }

  /** File metadata for a change event — skipped entirely when no sink is registered. */
  private fileChangeMeta(path: string): WorkspaceFileChange['metadata'] {
    return this.onFileChangeCallback ? this.getFileMeta(path) : null
  }

  /**
   * A file's stored bytes as the base of a change event's diff, read only
   * when a sink is registered and toDiffText would keep them: small, and
   * text by `mimeType`, the type the event will carry.
   */
  private diffBase(
    path: string,
    meta: { size: number; mime_type?: string | null } | null,
    mimeType = meta?.mime_type,
  ): Buffer | undefined {
    if (!this.onFileChangeCallback || !meta || meta.size > AdfWorkspace.MAX_DIFF_BYTES) return undefined
    if (!this.isTextLikeMimeType(mimeType ?? this.getMimeType(path))) return undefined
    return this.db.readFile(path)?.content
  }

  /**
   * Delete a file. The DB's DELETE only removes rows with protection = 'none'
   * (a belt-and-braces guard so no code path drops a protected row by
   * accident). Callers that hold an explicit authorization — a HIL-approved
   * `_protection_override` or an authorized script (same privilege as the UI)
   * — pass `force: true`, which clears the row's protection first so the
   * guarded DELETE can see it. Without force, deleting a protected file is a
   * silent no-op (returns false), which upstream must NOT report as
   * "not found" — check getFileProtection first and fail plainly.
   */
  deleteFile(relativePath: string, opts?: { force?: boolean }): boolean {
    refuseOwnerFile(relativePath)
    const audit = this.getAuditConfig()
    const metadata = this.fileChangeMeta(relativePath)
    if (audit.files) {
      // One BLOB read, and the brotli pass — multi-second on a large file —
      // happens BEFORE the transaction opens rather than under the write lock.
      const entry = this.db.readFile(relativePath)
      let archive: { json: string; data: Buffer } | null = null
      if (entry) {
        const json = JSON.stringify({
          path: relativePath,
          content_base64: entry.content.toString('base64'),
          mime_type: entry.mime_type,
          size: entry.size
        })
        archive = { json, data: brotliCompressSync(Buffer.from(json, 'utf-8'), BROTLI_ARCHIVE_OPTS) }
      }
      let deleted = false
      this.db.transaction(() => {
        if (archive) {
          this.db.insertAudit('file', { ref: relativePath, entryCount: 1, sizeBytes: archive.json.length, data: archive.data })
        }
        if (opts?.force && entry) this.db.setFileProtection(relativePath, 'none')
        deleted = this.db.deleteFile(relativePath)
      })
      if (deleted) {
        this.emitUmbilical('file.deleted', { path: relativePath })
        this.emitFileChange(relativePath, 'deleted', undefined, entry?.content, metadata)
        this.rewriteFileRefs([{ op: 'delete', path: relativePath }])
      }
      return deleted
    }
    const previous = this.diffBase(relativePath, metadata)
    if (opts?.force && this.db.fileExists(relativePath)) this.db.setFileProtection(relativePath, 'none')
    const deleted = this.db.deleteFile(relativePath)
    if (deleted) {
      this.emitUmbilical('file.deleted', { path: relativePath })
      this.emitFileChange(relativePath, 'deleted', undefined, previous, metadata)
      this.rewriteFileRefs([{ op: 'delete', path: relativePath }])
    }
    return deleted
  }

  getFileMeta(path: string): { path: string; mime_type: string | null; size: number; protection: FileProtectionLevel; authorized: boolean; created_at: string; updated_at: string } | null {
    return this.db.getFileMeta(path)
  }

  listFiles(): Array<{
    path: string
    size: number
    mime_type?: string
    protection: FileProtectionLevel
    authorized: boolean
    created_at: string
    updated_at: string
  }> {
    return this.db.listFiles().map((f) => ({
      path: f.path,
      size: f.size,
      mime_type: f.mime_type,
      protection: f.protection,
      authorized: f.authorized,
      created_at: f.created_at,
      updated_at: f.updated_at
    }))
  }

  listFilePage(prefix: string | undefined, limit: number | undefined): ReturnType<AdfDatabase['listFilePage']> {
    return this.db.listFilePage(prefix, limit)
  }

  fileExists(relativePath: string): boolean {
    return this.db.fileExists(relativePath)
  }

  renameInternalFile(oldPath: string, newPath: string): boolean {
    refuseOwnerFile(oldPath, newPath)
    const metadata = this.fileChangeMeta(oldPath)
    const previous = this.diffBase(oldPath, metadata)
    // The rename and the references that follow it commit together.
    const renamed = this.db.transaction(() => {
      const done = this.db.renameFile(oldPath, newPath)
      if (done) this.rewriteFileRefs([{ op: 'rename', from: oldPath, to: newPath }])
      return done
    })
    if (renamed) {
      // Model a rename as delete + create so existing file-change consumers do
      // not need a fourth operation and watches on either path are reliable.
      this.emitFileChange(oldPath, 'deleted', undefined, previous, metadata)
      this.emitFileChange(newPath, 'created', previous, undefined, this.fileChangeMeta(newPath))
    }
    return renamed
  }

  renameFolder(oldPrefix: string, newPrefix: string): number {
    const from = oldPrefix.replace(/\/$/, '')
    const to = newPrefix.replace(/\/$/, '')
    const moved = this.listFilePage(`${from}/`, undefined).files.map(file => ({
      path: file.path,
      newPath: to + file.path.slice(from.length),
      content: this.diffBase(file.path, file),
      metadata: this.onFileChangeCallback ? { ...file, mime_type: file.mime_type ?? null } : null
    }))
    refuseOwnerFile(...moved.flatMap(file => [file.path, file.newPath]))
    const count = this.db.transaction(() => {
      const changed = this.db.renameFolder(from, to)
      if (changed > 0) {
        this.rewriteFileRefs(moved.map(file => ({ op: 'rename' as const, from: file.path, to: file.newPath })))
      }
      return changed
    })
    if (count > 0) {
      for (const file of moved) {
        this.emitFileChange(file.path, 'deleted', undefined, file.content, file.metadata)
        this.emitFileChange(file.newPath, 'created', file.content, undefined, this.fileChangeMeta(file.newPath))
      }
    }
    return count
  }

  // The sinks are per-agent, not per-loop: registering through a forLoop() view
  // must land on the root, or the assignment would only create a shadowing own
  // property on the view and the agent's real sink would stay null.
  /** Register the assembled runtime's single file-change sink. */
  setOnFileChangeCallback(callback: ((change: WorkspaceFileChange) => void) | null): void {
    this.getRoot().onFileChangeCallback = callback
  }

  /** Register the single data-change sink (Studio IPC forwarder). */
  setOnDataChangeCallback(callback: ((scope: WorkspaceDataScope) => void) | null): void {
    this.getRoot().onDataChangeCallback = callback
  }

  /**
   * Register the sink for mid-session catalog changes. The runtime turns this
   * into a keyed `loop_inject`; the `{{skills-registry.json}}` prompt snapshot
   * is deliberately NOT rebuilt (that would break prompt caching mid-session).
   */
  setOnSkillRegistryChangedCallback(
    callback: ((json: string, result: SkillIndexResult) => void) | null,
  ): void {
    this.onSkillRegistryChangedCallback = callback
  }

  /**
   * Index skills now, skipping the debounce. Called at workspace open and at
   * session start; always runs — there is no subsystem switch.
   */
  refreshSkillIndex(): SkillIndexRunResult | null {
    return this.skillIndexer.refresh()
  }

  private emitDataChange(scope: WorkspaceDataScope): void {
    if (this.heldEvents) { this.heldEvents.push(() => this.emitDataChange(scope)); return }
    try {
      this.onDataChangeCallback?.(scope)
    } catch { /* notification is best-effort — never fail the write */ }
  }

  /**
   * Keep file references (`file_ref` blocks) pointing at the right file: a
   * rename or move rewrites the path, a delete leaves a tombstone. Rewrites
   * every loop row that names the file, then every live session's copy. Only
   * files some row references cost a scan; the set of referenced paths is
   * built once per process and kept current by loop writes.
   */
  private rewriteFileRefs(changes: FileRefChange[]): void {
    if (changes.length === 0) return
    const registry = this.db.getFileRefRegistry()
    try {
      if (!registry.referenced) {
        const referenced = new Set<string>()
        for (const row of this.db.getLoopRowsWithFileRefs()) {
          for (const block of parseLoopContent(row.content_json)) {
            if (isFileRefBlock(block) && !block.file_ref.deleted) referenced.add(block.file_ref.path)
          }
        }
        registry.referenced = referenced
      }
      if (!registry.affects(changes)) return
      this.db.transaction(() => {
        for (const row of this.db.getLoopRowsWithFileRefs()) {
          const content = parseLoopContent(row.content_json)
          const next = applyFileRefChanges(content, changes)
          if (next !== content) this.db.updateLoopContent(row.loop, row.seq, next)
        }
      })
      registry.noteChanges(changes)
    } catch (error) {
      // The file operation itself succeeded. A reference left behind resolves
      // as deleted at request time; it never fails a turn.
      console.error('[AdfWorkspace] Could not update file references:', error)
    }
    registry.notifyHolders(changes)
  }

  private emitFileChange(
    path: string,
    operation: WorkspaceFileChange['operation'],
    content: Buffer | undefined,
    previousContent: Buffer | undefined,
    metadata: WorkspaceFileChange['metadata'],
  ): void {
    if (this.heldEvents) { this.heldEvents.push(() => this.emitFileChange(path, operation, content, previousContent, metadata)); return }
    // Loaded media for this path no longer matches the file.
    this.db.getFileRefRegistry().invalidate(path)
    // Ahead of the callback guard: skill indexing must happen for every writer
    // whether or not a runtime is attached to this workspace. The indexer's own
    // write targets skills-registry.json, which is not a watched path, so this
    // cannot recurse.
    this.skillIndexer.notifyPath(path)
    // Every writer, binary files and deletes included: `file_updated` carries
    // text writes only, so file lists follow this coalesced signal instead.
    this.emitDataChange('files')
    if (!this.onFileChangeCallback) return
    const mimeType = metadata?.mime_type ?? this.getMimeType(path)
    this.onFileChangeCallback({
      path,
      operation,
      content: this.toDiffText(content, mimeType),
      previousContent: this.toDiffText(previousContent, mimeType),
      source: currentSourceOrUnknown(),
      metadata,
    })
  }

  /**
   * Bytes a file-change diff carries. Past this the decode alone costs more
   * than any consumer gains — editors and watchers refetch large files anyway,
   * so the change fires without text rather than stringifying megabytes.
   */
  private static readonly MAX_DIFF_BYTES = 1024 * 1024

  private toDiffText(content: Buffer | undefined, mimeType: string | null | undefined): string | undefined {
    if (!content || !this.isTextLikeMimeType(mimeType)) return undefined
    if (content.length > AdfWorkspace.MAX_DIFF_BYTES) return undefined
    return content.toString('utf-8')
  }

  private isTextLikeMimeType(mimeType: string | null | undefined): boolean {
    return !!mimeType && (
      mimeType.startsWith('text/') ||
      mimeType === 'application/json' ||
      mimeType === 'application/xml' ||
      mimeType === 'application/javascript'
    )
  }

  setFileProtection(path: string, protection: FileProtectionLevel): boolean {
    refuseOwnerFile(path)
    return this.db.setFileProtection(path, protection)
  }

  getFileProtection(path: string): FileProtectionLevel | null {
    return this.db.getFileProtection(path)
  }

  isFileAuthorized(path: string): boolean {
    return this.db.getFileAuthorized(path)
  }

  setFileAuthorized(path: string, authorized: boolean): boolean {
    return this.db.setFileAuthorized(path, authorized)
  }

  getMimeType(path: string): string {
    return AdfWorkspace.mimeTypeForPath(path)
  }

  /** Extension → MIME lookup; pure, usable without an open workspace. */
  static mimeTypeForPath(path: string): string {
    const ext = path.split('.').pop()?.toLowerCase()
    const mimeTypes: Record<string, string> = {
      // Text / code
      md: 'text/markdown', txt: 'text/plain', json: 'application/json',
      js: 'text/javascript', ts: 'text/typescript', py: 'text/x-python',
      html: 'text/html', css: 'text/css', csv: 'text/csv',
      xml: 'application/xml', yaml: 'text/yaml', yml: 'text/yaml',
      sh: 'text/x-shellscript', sql: 'text/x-sql', toml: 'text/toml',
      ini: 'text/plain', env: 'text/plain', log: 'text/plain',
      // Line/record textual formats — must be text so cat/head/coreutils see
      // bytes, not a binary placeholder.
      ndjson: 'application/x-ndjson', jsonl: 'application/x-ndjson',
      tsv: 'text/tab-separated-values', tab: 'text/tab-separated-values',
      text: 'text/plain', conf: 'text/plain', cfg: 'text/plain',
      // Images
      png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
      gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
      ico: 'image/x-icon', bmp: 'image/bmp', tiff: 'image/tiff', tif: 'image/tiff',
      // Audio
      mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg',
      flac: 'audio/flac', aac: 'audio/aac', m4a: 'audio/mp4', weba: 'audio/webm',
      // Video
      mp4: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg',
      avi: 'video/x-msvideo', mov: 'video/quicktime', mkv: 'video/x-matroska',
      // Documents
      pdf: 'application/pdf', doc: 'application/msword',
      docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      xls: 'application/vnd.ms-excel',
      xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ppt: 'application/vnd.ms-powerpoint',
      pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      // Archives
      zip: 'application/zip', gz: 'application/gzip', tar: 'application/x-tar',
      '7z': 'application/x-7z-compressed', rar: 'application/vnd.rar',
      // Fonts
      woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
      // Data
      wasm: 'application/wasm', parquet: 'application/vnd.apache.parquet',
      arrow: 'application/vnd.apache.arrow.file',
    }
    return mimeTypes[ext ?? ''] ?? 'application/octet-stream'
  }

  // ===========================================================================
  // Tasks
  // ===========================================================================

  insertTask(id: string, tool: string, args: string, origin?: string, requiresAuthorization?: boolean, executorManaged?: boolean, approvalMeta?: string): void {
    this.db.insertTask(id, tool, args, origin, requiresAuthorization, executorManaged, approvalMeta, this.boundLoop)
    this.emitDataChange('tasks')
  }

  getTask(id: string): TaskEntry | null {
    return this.db.getTask(id)
  }

  /** False when nothing changed: the task does not exist or was cancelled (cancelled is final). */
  updateTaskStatus(id: string, status: TaskStatus, result?: string, error?: string): boolean {
    const changed = this.db.updateTaskStatus(id, status, result, error)
    if (changed) this.emitDataChange('tasks')
    return changed
  }

  /**
   * Mark a task running and return the signal that cancelTask and
   * abortTaskRuns abort. Null when the task cannot run (missing or cancelled).
   * Pair with endTaskRun, called once the run has actually returned.
   */
  startTaskRun(id: string): AbortSignal | null {
    if (!this.updateTaskStatus(id, 'running')) return null
    const controller = new AbortController()
    this.getRoot().taskRuns.set(id, controller)
    return controller.signal
  }

  /**
   * The run that startTaskRun returned `signal` for has returned. A newer run
   * of the same task is kept. False when the run was no longer tracked: the
   * file closed meanwhile (closeTaskRuns wrote its row), or a newer run owns it.
   */
  endTaskRun(id: string, signal: AbortSignal): boolean {
    const runs = this.getRoot().taskRuns
    if (runs.get(id)?.signal !== signal) return false
    runs.delete(id)
    return true
  }

  /** A run of this task started here has not returned yet (it may be aborted and still going). */
  hasTaskRun(id: string): boolean {
    return this.getRoot().taskRuns.has(id)
  }

  /**
   * Abort every task run in flight: the agent is stopping. A row stays
   * `running` until its run returns; runTask then writes it `cancelled`
   * (signal reason TASK_RUN_AGENT_STOPPED) and reports nothing, since nothing
   * is left to wake.
   */
  abortTaskRuns(): void {
    for (const run of this.getRoot().taskRuns.values()) run.abort(TASK_RUN_AGENT_STOPPED)
  }

  /**
   * Cancel a pending task, or a running one this workspace can stop. A pending
   * row becomes `cancelled` (final) at once. A running one has its run aborted
   * and stays `running` until the run returns; runTask then writes it
   * `cancelled`. False when there was nothing it can cancel: unknown id,
   * finished, awaiting approval, or running with no tracked run (an approved
   * call running inside a turn).
   */
  cancelTask(id: string): boolean {
    const status = this.getTask(id)?.status
    const run = this.getRoot().taskRuns.get(id)
    if (status === 'pending') {
      this.updateTaskStatus(id, 'cancelled')
      return true
    }
    if (status !== 'running' || !run) return false
    run.abort()
    return true
  }

  /**
   * The file is closing: abort the task runs still in flight. A run that has
   * not returned by now cannot write its row once the file is closed, so the
   * row is written `failed` saying so; it is not `cancelled`, since the work
   * may still be going on.
   */
  private closeTaskRuns(): void {
    this.abortTaskRuns()
    for (const id of this.taskRuns.keys()) {
      this.updateTaskStatus(id, 'failed', undefined, TASK_RUN_LEFT_RUNNING)
    }
    this.taskRuns.clear()
  }

  setTaskRequiresAuthorization(id: string, value: true): void {
    this.db.setTaskRequiresAuthorization(id, value)
    this.emitDataChange('tasks')
  }

  setTaskExecutorManaged(id: string, value: true): void {
    this.db.setTaskExecutorManaged(id, value)
  }

  setTaskApprovalMeta(id: string, approvalMeta: string): void {
    this.db.setTaskApprovalMeta(id, approvalMeta)
  }

  updateTaskArgs(id: string, args: string): void {
    this.db.updateTaskArgs(id, args)
    this.emitDataChange('tasks')
  }

  getTasksByStatus(status: TaskStatus, limit?: number): TaskEntry[] {
    return this.db.getTasksByStatus(status, limit)
  }

  getAllTasks(limit?: number): TaskEntry[] {
    return this.db.getAllTasks(limit)
  }

  // ===========================================================================
  // Logs
  // ===========================================================================

  private _onLogCallback?: (level: string, origin: string | null, event: string | null, target: string | null, message: string) => void
  private _firingLogTrigger = false
  private _loggingConfigCache: { config: LoggingConfig | undefined; timestamp: number } | null = null
  private _logInsertCount = 0

  private static readonly LOG_SEVERITY: Record<string, number> = { debug: 0, info: 1, warn: 2, error: 3 }
  private static readonly LOGGING_CONFIG_CACHE_MS = 5000

  private getLoggingConfig(): LoggingConfig | undefined {
    const now = Date.now()
    if (this._loggingConfigCache && (now - this._loggingConfigCache.timestamp) < AdfWorkspace.LOGGING_CONFIG_CACHE_MS) {
      return this._loggingConfigCache.config
    }
    try {
      const cfg = this.db.getConfig()
      this.getRoot()._loggingConfigCache = { config: cfg.logging, timestamp: now }
      return cfg.logging
    } catch {
      return undefined
    }
  }

  private shouldLog(level: string, origin: string | null): boolean {
    const config = this.getLoggingConfig()
    if (!config) return true

    const severity = AdfWorkspace.LOG_SEVERITY[level] ?? 1

    if (config.rules && origin) {
      for (const rule of config.rules) {
        if (this.logGlobMatch(rule.origin, origin)) {
          return severity >= (AdfWorkspace.LOG_SEVERITY[rule.min_level] ?? 1)
        }
      }
    }

    return severity >= (AdfWorkspace.LOG_SEVERITY[config.default_level] ?? 1)
  }

  private logGlobMatch(pattern: string, value: string): boolean {
    const regex = new RegExp('^' + pattern.replace(/\./g, '\\.').replace(/\*/g, '.*') + '$')
    return regex.test(value)
  }

  /** Per-agent sink — registered on the root, not on a forLoop() view. */
  setOnLogCallback(cb: (level: string, origin: string | null, event: string | null, target: string | null, message: string) => void): void {
    this.getRoot()._onLogCallback = cb
  }

  // A11: 50k, not 10k. adf_logs is now shared by up to 7 cognition streams
  // (main + 6 loops); a single 10k cap divided ~7 ways aged loop diagnostics out
  // within minutes of activity. The table is one brotli-free row per line, so
  // 50k is a modest on-disk cost for keeping per-loop diagnostics readable.
  private static readonly DEFAULT_MAX_LOG_ROWS = 50_000
  private static readonly TRIM_INTERVAL = 100

  /** `opts.trigger: false` writes the row without firing on_logs. */
  insertLog(level: string, origin: string | null, event: string | null, target: string | null, message: string, data?: unknown, opts?: { trigger?: boolean }): void {
    if (!this.shouldLog(level, origin)) return

    this.db.insertLog(level, origin, event, target, message, data, this.boundLoop)

    // Amortized ring-buffer trim: check every TRIM_INTERVAL inserts. The counter
    // and the recursion guard are per-AGENT (one log table, one sink), so both
    // must be read AND written on the root — a view's own write would shadow.
    const root = this.getRoot()
    root._logInsertCount++
    if (root._logInsertCount >= AdfWorkspace.TRIM_INTERVAL) {
      root._logInsertCount = 0
      const config = this.getLoggingConfig()
      const maxRows = config?.max_rows
      // undefined → use default; null → unlimited
      if (maxRows !== null) {
        try { this.db.trimLogs(maxRows ?? AdfWorkspace.DEFAULT_MAX_LOG_ROWS) } catch { /* non-fatal */ }
      }
    }

    // Fire on_logs trigger — with anti-recursion guard
    if (opts?.trigger !== false && root._onLogCallback && !root._firingLogTrigger) {
      root._firingLogTrigger = true
      try { root._onLogCallback(level, origin, event, target, message) } catch { /* never block logging */ }
      finally { root._firingLogTrigger = false }
    }
  }

  getLogs(limit?: number): Array<{ id: number; level: string; origin: string | null; event: string | null; target: string | null; message: string; data: string | null; created_at: number }> {
    return this.db.getLogs(limit)
  }

  getLogsAfterId(afterId: number, limit?: number): Array<{ id: number; level: string; origin: string | null; event: string | null; target: string | null; message: string; data: string | null; created_at: number }> {
    return this.db.getLogsAfterId(afterId, limit)
  }

  clearLogs(): void {
    this.db.clearLogs()
  }

  // ===========================================================================
  // Direct SQL (for db_query / db_execute tools)
  // ===========================================================================

  listLocalTables(): Array<{ name: string; row_count: number }> {
    return this.db.listLocalTables()
  }

  dropLocalTable(name: string): boolean {
    const dropped = this.db.dropLocalTable(name)
    if (dropped) this.emitDataChange('tables')
    return dropped
  }

  querySQL(sql: string, params?: unknown[]): unknown[] {
    return this.db.querySQL(sql, params)
  }

  querySQLPreview(sql: string, params: unknown[] | undefined, limit: number): { rows: unknown[]; total: number } {
    return this.db.querySQLPreview(sql, params, limit)
  }

  schemaVersion(): number {
    return this.db.schemaVersion()
  }

  canReadElsewhere(): boolean {
    return this.db.canReadElsewhere()
  }

  readElsewhere(
    sql: string, params: unknown[] | undefined, limit: number | undefined, schemaVersion: number, opts?: DbReadOptions,
  ): Promise<DbReadOutcome> {
    return this.db.readElsewhere(sql, params, limit, schemaVersion, opts)
  }

  /**
   * Static analysis of the objects a statement resolves to (see
   * AdfDatabase.analyzeStatement). Used by db_query/db_execute to enforce
   * table-access rules on what the statement touches, not on its text.
   */
  analyzeSQL(
    sql: string,
    params?: unknown[]
  ): StatementAnalysis {
    return this.db.analyzeStatement(sql, params)
  }

  executeSQL(sql: string, params?: unknown[], verify?: WriteCheck): { changes: number } {
    const result = this.db.executeSQL(sql, params, verify)
    // DDL (CREATE/DROP/ALTER) reports 0 changes but still mutates — emit unconditionally.
    this.emitDataChange('tables')
    return result
  }

  /** The slow write in progress on this file, if any (see AdfDatabase.asSlowWrite). */
  slowWrite(): Promise<void> | null {
    return this.db.slowWrite
  }

  asSlowWrite<T>(run: () => Promise<T>): Promise<T> {
    return this.db.asSlowWrite(run)
  }

  isQuickWrite(sql: string, params: unknown[] | undefined, analysis: StatementAnalysis): boolean {
    return this.db.isQuickWrite(sql, params, analysis)
  }

  /** Off the event loop, for a statement that may be slow: see AdfDatabase.executeElsewhere. */
  async executeElsewhere(
    sql: string, params: unknown[] | undefined, analysis: StatementAnalysis, schemaVersion: number,
    confirm: () => boolean, attempt: number, opts?: DbReadOptions & { verify?: WriteCheck },
  ): Promise<DbWriteOutcome> {
    const outcome = await this.db.executeElsewhere(sql, params, analysis, schemaVersion, confirm, attempt, opts)
    if (outcome.status === 'ok') this.emitDataChange('tables')
    return outcome
  }

  // ===========================================================================
  // Lifecycle
  // ===========================================================================

  private startAutoCheckpoint(): void {
    // Random phase offset: every workspace uses the same fixed period, so
    // agents opened together would otherwise checkpoint on the same tick —
    // N synchronous checkpoints back-to-back on the shared main thread.
    const delay = Math.floor(Math.random() * AdfWorkspace.AUTO_CHECKPOINT_MS)
    this.autoCheckpointStartTimer = setTimeout(() => {
      this.autoCheckpointStartTimer = null
      this.autoCheckpointTimer = setInterval(() => {
        try {
          this.db.checkpointPassive()
        } catch {
          // DB may be closed during shutdown — ignore
        }
      }, AdfWorkspace.AUTO_CHECKPOINT_MS)
      this.autoCheckpointTimer.unref()
    }, delay)
    this.autoCheckpointStartTimer.unref()
  }

  checkpoint(): void {
    this.db.checkpoint()
  }

  close(): void {
    // A forLoop() view borrows the root's connection, checkpoint timers and
    // skill indexer; it must never close the file (or dispose the indexer) out
    // from under the agent or the other loops. The root owns the lifecycle.
    if (this.loopHost) return
    this.closeTaskRuns()
    this.skillIndexer.dispose()
    if (this.autoCheckpointStartTimer) {
      clearTimeout(this.autoCheckpointStartTimer)
      this.autoCheckpointStartTimer = null
    }
    if (this.autoCheckpointTimer) {
      clearInterval(this.autoCheckpointTimer)
      this.autoCheckpointTimer = null
    }
    // Ordering invariant: checkpoint (flush WAL into the main .adf) happens
    // BEFORE AdfDatabase.close(), which writes the clean-close marker as its
    // final write (last in-process connection only) and then lets SQLite
    // itself remove -wal/-shm when the genuinely-last connection closes.
    // The checkpoint is best-effort — a BUSY checkpoint must not prevent the
    // close (sqlite auto-checkpoints on the last connection close anyway).
    // NOTE: there is no cross-process lock here; another process holding the
    // same .adf is handled by the refcount in AdfDatabase.close() (in-process)
    // and by reapSidecars' exclusive-lock probe returning 'busy' (cross-process).
    try {
      this.db.checkpoint()
    } catch { /* e.g. already-closed db during shutdown races */ }
    this.db.close()
  }

  dispose(): void {
    this.close()
  }

  getDatabase(): AdfDatabase {
    return this.db
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)
  }

  /** AdfDatabase.immediateTransaction: an atomic check-then-write against other connections to the file. */
  immediateTransaction<T>(fn: () => T, busyTimeoutMs?: number): T {
    return this.db.immediateTransaction(fn, busyTimeoutMs)
  }
}
