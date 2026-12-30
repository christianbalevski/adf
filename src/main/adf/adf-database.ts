import { NETWORK_FILE } from '../../shared/utils/agent-network'
import { NETWORK_FILE_MAX_CHARS } from '../services/network-rules'
/**
 * ADF Database Layer
 *
 * SQLite wrapper for .adf files implementing the v0.2 specification.
 * All persistence operations go through this class.
 */

import Database from 'better-sqlite3'
import { nanoid as _nanoid } from 'nanoid'

/** Short 10-char IDs — sufficient for per-agent uniqueness */
const nanoid = () => _nanoid(10)
import { existsSync, unlinkSync, renameSync, copyFileSync, readdirSync, readFileSync, openSync, closeSync, lstatSync, fstatSync, fsyncSync, statSync, mkdtempSync, rmSync, promises as fsp } from 'fs'
import { tmpdir } from 'os'
import { createHash, type Hash } from 'crypto'
import { brotliDecompressSync } from 'zlib'
import { assertSafeBrotliRuntime } from '../utils/brotli-runtime-guard'
import { basename, dirname, join, resolve } from 'path'
import type { ContentBlock, LLMMessage } from '../../shared/types/provider.types'
import type { MailboxQuery, OutboxQuery } from '../../shared/types/adf.types'
import type { ShareContents } from '../../shared/types/ipc.types'
import { stripHistory } from './agent-history'
import { omitShareTables } from './share-tables'
import { vecExtensionPath } from './vec-extension'
import { copyAgentFile, copyInFlight, interruptCopies, recordWrites, writeCopy, type RecordedWrites } from './agent-copy'
import { AdfSchemaAlteredError, checkAdfSchema, enforceAdfSchema, openAdfForWrite } from './schema-guard'
import { AgentConfigUnreadableError, checkAgentConfig, parseAgentConfig, readAgentConfig, unusableSwitches, withoutUnusable } from './agent-config-read'
import { hashContent } from './content-digest'
import { ARCHIVE_MAX_SNAPSHOT_BYTES } from './archived-loop-page'
import type { SignShareLineage } from './share-lineage'
import { fileRefRegistry, type FileRefRegistry } from './file-ref-registry'
import { dbReadInFlight, readElsewhere, stopDbReaders, tryElsewhere, type DbReadOptions, type DbReadOutcome } from './db-reader'
import { previewRows } from './db-preview'
import { createTrialDir, MAX_GROWTH_BYTES, MAX_MEMORY_BYTES, maxCopyBytes, memoryNote, REPEAT_WITHIN_MS, removeTrialDir, type DbTrialResult } from './db-trial'
import { MAX_ROWS, runsInPlace, UNKNOWN, type Opcode, type Size } from './statement-cost'
import { WalMark } from './wal-mark'
import type {
  AdfProviderConfig,
  AgentConfig,
  StoredAttachment,
  CreateAgentOptions,
  LoopEntry,
  LoopTokenUsage,
  InboxMessage,
  OutboxMessage,
  Timer,
  TimerSchedule,
  FileEntry,
  FileProtectionLevel,
  MetaProtectionLevel,
  InboxStatus,
  OutboxStatus,
  TaskEntry,
  TaskStatus,
  TriggersConfigV3,
  TriggerTypeV3
} from '../../shared/types/adf-v02.types'
import {
  DEFAULT_TOOLS as defaultTools,
  AUDIT_DEFAULTS,
  getDefaultDocumentContent,
  DEFAULT_MIND_CONTENT,
  DEFAULT_MIND_LOG_CONTENT,
  DEFAULT_SOUL_CONTENT
} from '../../shared/types/adf-v02.types'
import { pickAgentIcon } from '../../shared/constants/agent-icons'
import { TOOL_NAME_RENAMES } from './adf-schema'
import { DEFAULT_AGENT_CONFIG } from '../../shared/constants/adf-defaults'
import { mergeAgentTemplate, validateTemplateFilePath } from '../../shared/utils/agent-template'
import {
  decrypt
} from '../crypto/identity-crypto'
import { effectiveAudit } from '../../shared/utils/effective-audit'

/**
 * `adf_meta` key marking that this file's loops have been grandfathered onto
 * the declared `loop_send`/`loop_list` (see `getConfig`). Written once per
 * file; its presence is what makes the backfill a migration rather than a
 * standing rule that would override the owner.
 */
const LOOP_TOOLS_BACKFILL_META = 'adf_loop_tools_backfilled'
/**
 * The pre-allow-list ESSENTIALS every loop implicitly held. Pinned here rather
 * than read from `DEFAULT_NEW_LOOP_TOOLS`: the grandfather restores what a
 * legacy loop actually had, and later additions to the new-loop seed must not
 * leak into old files through it.
 */
const LEGACY_ESSENTIAL_LOOP_TOOLS = ['loop_send', 'loop_list'] as const

/**
 * Built-in tools ADF once shipped and no longer runs. `getConfig` strips them
 * from the host's declarations and every loop's allow-list, so old files stop
 * showing them in sys_get_config and the config panel. A name here must never
 * be reused for a new tool — it would be erased on read.
 */
const RETIRED_TOOL_NAMES: ReadonlySet<string> = new Set([
  'peer_save', 'peer_list', 'peer_get', 'peer_update', 'peer_remove', 'msg_peers',
  'plan', 'shell', 'fs_edit', 'sys_execute_code', 'fn_call', 'sys_run_document',
  'archive_read', 'skill_install', 'skill_remove'
])

/**
 * LoopEntry plus the storage-level `ord` position override (set only on
 * compaction summaries). Kept out of the shared LoopEntry type — ord is a
 * loop-table ordering detail, not part of the conversation contract.
 */
export type LoopEntryRow = LoopEntry & { ord?: number }

export interface IdentityRow {
  purpose: string
  value: Buffer
  encryption_algo: string
  salt: Buffer | null
  kdf_params: string | null
}

export interface AdfBootStatus {
  autostart: boolean
  agentId: string
  agentName: string
  hasEncryptedIdentity: boolean
}

export type AdfBootStatusResult =
  | {
      status: AdfBootStatus
      /** Full parsed agent config from the same readonly peek. */
      config: AgentConfig
      /** The text of the file's network limit. */
      networkFile: string | null
      /** The file holds a sign-in of its own for a model provider. */
      providerKey: boolean
      error?: undefined
      refused?: undefined
    }
  /** `refused`: no open accepts the file (AdfSchemaAlteredError, AgentConfigUnreadableError). */
  | { status: null; config?: undefined; error: string; refused?: true }

export interface AdfOpenOptions {
  /**
   * Always run the full O(file-size) `PRAGMA integrity_check`, bypassing the
   * clean-close marker fast path. Intended for an explicit repair/verify
   * command; normal opens should leave this unset.
   */
  forceIntegrityCheck?: boolean
  /** The file is a work copy the caller removes if this open fails: migrate it without a backup. */
  disposable?: boolean
}

/** Latest ADF schema version. Files at this version skip the migration ladder on open. */
export const ADF_LATEST_SCHEMA_VERSION = 32

/**
 * The oldest schema version open() upgrades: its migration ladder starts at
 * the v3 → v4 step. An older file is refused before anything is written to it.
 */
export const ADF_OLDEST_MIGRATABLE_SCHEMA_VERSION = 3

/**
 * open() refused a file older than ADF_OLDEST_MIGRATABLE_SCHEMA_VERSION, or
 * one with no schema version that does not have the layout of a clone
 * (schemaVersion 0). No backup, no migration step, no marker delete.
 * `unchanged`: refused before any connection could fold a -wal into the
 * file (the usual case), so the sentence can say the file was not changed.
 */
export class AdfSchemaTooOldError extends Error {
  readonly code = 'schema_too_old'
  constructor(readonly filePath: string, readonly schemaVersion: number, opts: { unchanged?: boolean } = {}) {
    const name = basename(filePath)
    super(
      (schemaVersion > 0
        ? `${name} uses schema v${schemaVersion}, which this version cannot upgrade`
        : `${name} has no schema version and an older layout, which this version cannot upgrade`) +
      ` (it upgrades v${ADF_OLDEST_MIGRATABLE_SCHEMA_VERSION} and later; no released version upgrades older files).` +
      `${opts.unchanged === false ? '' : ' The file was not changed.'}` +
      ' See "An agent file uses schema v2" in the ADF troubleshooting guide.'
    )
    this.name = 'AdfSchemaTooOldError'
  }
}

/**
 * How long open() waits for another program's lock on the file. The first
 * write that open() always does gives up after it, so an open waits once and
 * not once per write. Afterwards the connection has its own busy_timeout
 * (applyPragmas).
 */
export const OPEN_BUSY_TIMEOUT_MS = 1500

/**
 * Another program holds the lock of an agent file: open() gave up after
 * OPEN_BUSY_TIMEOUT_MS, or the mint of an identity after its own short wait.
 * The message is for the user. The file is healthy, and trying again works
 * once the other program is done.
 */
export class AgentFileBusyError extends Error {
  readonly code = 'agent_file_busy'
  constructor(readonly filePath: string) {
    super(`${basename(filePath)} is busy (another program is writing it); try again.`)
    this.name = 'AgentFileBusyError'
  }
}

/**
 * adf_meta key written by close() as the final write before the connection
 * closes, and deleted by open() once the file is deemed healthy. Presence on
 * open ⇒ previous session shut down cleanly ⇒ the full integrity_check can be
 * skipped. See AdfDatabase.open() for the full invariant.
 */
export const CLEAN_CLOSE_META_KEY = 'adf_clean_close'

/**
 * Longest the v28 migration spends decoding audit blobs, which come with the
 * file. Rows left over keep NULL columns, as an unreadable blob does.
 */
const AUDIT_BACKFILL_BUDGET_MS = 5_000

/** SQLite VDBE P5 flag: OpenRead/OpenWrite P2 is a register, not a root page. */
const OPFLAG_P2ISREG = 0x10

/** Render a meta counter value: integers stay integral (a token total must not
 *  become "32834693.0"), fractions lose float noise (0.1+0.2 → "0.3"). */
function formatMetaNumber(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(10)))
}

/** Derive a URL-safe handle from a name: lowercase, non-alphanumeric → hyphens, collapse runs, trim. */
function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'untitled'
}

// =============================================================================
// Schema SQL (v0.2 - all tables prefixed with adf_)
// =============================================================================

// Exported so the spec drift test (tests/unit/adf-schema-spec-sync.test.ts) can
// assert the ADF spec's §3.2 DDL stays in lockstep with the live schema.
export const SCHEMA_SQL = `
-- 1. Format metadata & schema versioning
CREATE TABLE IF NOT EXISTS adf_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  protection TEXT NOT NULL DEFAULT 'none' CHECK(protection IN ('none','readonly','increment'))
);

-- 2. Agent configuration (single row)
CREATE TABLE IF NOT EXISTS adf_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  config_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 3. Agent processing loop (LLM conversation history)
-- seq is lifetime-stable identity; ord is an optional position override so a
-- compaction summary can sort BEFORE preserved tail rows without renumbering
-- them. Ordering key everywhere: COALESCE(ord, seq), seq.
-- The loop column names the cognition stream the row belongs to ('main' is the
-- membrane-facing mind); seq stays globally unique, ordering within a stream is
-- the WHERE loop = ? filter.
CREATE TABLE IF NOT EXISTS adf_loop (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  role TEXT NOT NULL,
  content_json TEXT NOT NULL,
  model TEXT,
  tokens TEXT,
  created_at INTEGER NOT NULL,
  ord INTEGER,
  loop TEXT NOT NULL DEFAULT 'main'
);
CREATE INDEX IF NOT EXISTS idx_adf_loop_loop_seq ON adf_loop(loop, seq);
-- Expression index on the display ordering key COALESCE(ord, seq), seq so
-- streamed reads (getLoopEntriesBefore/getLastAssistantTokens/DOC_GET_CHAT_OLDER)
-- seek AND sort from the index instead of building a TEMP B-TREE per read. The
-- (loop, seq) index above is retained for deleteLoopBySeqs' seq IN (...) form.
CREATE INDEX IF NOT EXISTS idx_adf_loop_stream ON adf_loop(loop, COALESCE(ord, seq), seq);

-- 4. Received messages (ALF)
CREATE TABLE IF NOT EXISTS adf_inbox (
  id TEXT PRIMARY KEY,
  message_id TEXT,
  "from" TEXT NOT NULL,
  "to" TEXT,
  reply_to TEXT,
  network TEXT DEFAULT 'devnet',
  thread_id TEXT,
  parent_id TEXT,
  subject TEXT,
  content TEXT NOT NULL,
  content_type TEXT,
  attachments TEXT,
  meta TEXT,
  sender_alias TEXT,
  recipient_alias TEXT,
  owner TEXT,
  card TEXT,
  return_path TEXT,
  source TEXT DEFAULT 'mesh',
  source_context TEXT,
  sent_at INTEGER,
  received_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'unread',
  original_message TEXT
);
CREATE INDEX IF NOT EXISTS idx_adf_inbox_status ON adf_inbox(status);
CREATE INDEX IF NOT EXISTS idx_adf_inbox_received ON adf_inbox(received_at);
CREATE INDEX IF NOT EXISTS idx_adf_inbox_thread ON adf_inbox(thread_id);
CREATE INDEX IF NOT EXISTS idx_adf_inbox_from ON adf_inbox("from");
CREATE INDEX IF NOT EXISTS idx_adf_inbox_source ON adf_inbox(source);
CREATE INDEX IF NOT EXISTS idx_adf_inbox_message_id ON adf_inbox(message_id);

-- 5. Sent messages (ALF)
CREATE TABLE IF NOT EXISTS adf_outbox (
  id TEXT PRIMARY KEY,
  message_id TEXT,
  "from" TEXT NOT NULL,
  "to" TEXT NOT NULL,
  address TEXT DEFAULT '',
  reply_to TEXT,
  network TEXT DEFAULT 'devnet',
  thread_id TEXT,
  parent_id TEXT,
  subject TEXT,
  content TEXT NOT NULL,
  content_type TEXT,
  attachments TEXT,
  meta TEXT,
  sender_alias TEXT,
  recipient_alias TEXT,
  owner TEXT,
  card TEXT,
  return_path TEXT,
  status_code INTEGER,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER,
  status TEXT NOT NULL DEFAULT 'pending',
  original_message TEXT
);
CREATE INDEX IF NOT EXISTS idx_adf_outbox_status ON adf_outbox(status);
CREATE INDEX IF NOT EXISTS idx_adf_outbox_thread ON adf_outbox(thread_id);
CREATE INDEX IF NOT EXISTS idx_adf_outbox_message_id ON adf_outbox(message_id);
-- created_at is the sort key of every outbox read (getOutboxMessages,
-- getOutboxByStatus, findOutboxByPlatformMessageId); without it each one builds a TEMP
-- B-TREE over the whole table.
CREATE INDEX IF NOT EXISTS idx_adf_outbox_created ON adf_outbox(created_at);

-- 6. Scheduled wake events
CREATE TABLE IF NOT EXISTS adf_timers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_json TEXT NOT NULL,
  next_wake_at INTEGER NOT NULL,
  payload TEXT,
  scope TEXT NOT NULL DEFAULT '["system"]',
  lambda TEXT,
  warm INTEGER NOT NULL DEFAULT 0,
  run_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_fired_at INTEGER,
  locked INTEGER NOT NULL DEFAULT 0,
  expired INTEGER NOT NULL DEFAULT 0,
  loop TEXT
);
CREATE INDEX IF NOT EXISTS idx_adf_timers_wake ON adf_timers(next_wake_at);

-- 7. All files (document, mind, and supporting files)
CREATE TABLE IF NOT EXISTS adf_files (
  path TEXT PRIMARY KEY,
  content BLOB NOT NULL,
  mime_type TEXT,
  size INTEGER NOT NULL,
  protection TEXT NOT NULL DEFAULT 'none' CHECK(protection IN ('read_only','no_delete','none')),
  authorized INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 8. Audit storage (compressed snapshots of cleared/deleted data).
-- Seq-addressable: loop snapshots carry the adf_loop seq range they archived;
-- per-message/file snapshots carry a ref (message id / file path) instead.
CREATE TABLE IF NOT EXISTS adf_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  start_seq INTEGER,
  end_seq INTEGER,
  ref TEXT,
  entry_count INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  data BLOB NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_adf_audit_source_start ON adf_audit(source, start_seq);

-- 9. Identity / key storage (schema only, no auth logic yet)
CREATE TABLE IF NOT EXISTS adf_identity (
  purpose TEXT PRIMARY KEY,
  value BLOB NOT NULL,
  encryption_algo TEXT DEFAULT 'plain',
  salt BLOB,
  kdf_params TEXT,
  code_access INTEGER NOT NULL DEFAULT 0
);

-- 9b. Attestations (delegation certificates; public by design, stored plain).
-- raw_json preserves the exact signed canonical fields — verification never
-- depends on column round-tripping.
CREATE TABLE IF NOT EXISTS adf_attestations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  role TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  expires_at TEXT,
  scope TEXT,
  signature TEXT NOT NULL,
  raw_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_adf_attestations_subject ON adf_attestations(subject);

-- 10. Tasks (async tool interception)
CREATE TABLE IF NOT EXISTS adf_tasks (
  id TEXT PRIMARY KEY,
  tool TEXT NOT NULL,
  args TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  result TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  completed_at INTEGER,
  origin TEXT,
  requires_authorization INTEGER NOT NULL DEFAULT 0,
  executor_managed INTEGER NOT NULL DEFAULT 0,
  approval_meta TEXT,
  loop TEXT
);
CREATE INDEX IF NOT EXISTS idx_adf_tasks_status ON adf_tasks(status);

-- 11. Structured log
CREATE TABLE IF NOT EXISTS adf_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  level TEXT NOT NULL DEFAULT 'info',
  origin TEXT,
  event TEXT,
  target TEXT,
  message TEXT NOT NULL,
  data TEXT,
  created_at INTEGER NOT NULL,
  loop TEXT
);
CREATE INDEX IF NOT EXISTS idx_adf_logs_level ON adf_logs(level);
CREATE INDEX IF NOT EXISTS idx_adf_logs_origin ON adf_logs(origin);

`

/** Immutable usage rows shared by repeated context reads. */
export type AssistantTokenRows = ReadonlyArray<Readonly<{ seq: number; tokens: Readonly<LoopTokenUsage> }>>

// One retained stream per connection, with both row and serialized-size caps.
// A large history still reads correctly; it simply does not populate the cache.
const MAX_CACHED_USAGE_ROWS = 10_000
const MAX_CACHED_USAGE_CHARS = 512 * 1024

const INBOX_READ_COLUMNS = `id, message_id, "from", "to", reply_to, network, thread_id, parent_id,
  subject, content, content_type, attachments, meta, sender_alias, recipient_alias, owner,
  card, return_path, source, source_context, sent_at, received_at, status`

const FILE_LIST_COLUMNS = 'path, mime_type, size, protection, authorized, created_at, updated_at'

interface FileListRow {
  path: string
  mime_type: string | null
  size: number
  protection: FileProtectionLevel
  authorized: number
  created_at: string
  updated_at: string
}

type FileListEntry = Omit<FileListRow, 'mime_type' | 'authorized'> & {
  mime_type?: string
  authorized: boolean
}

/** Exclusive upper bound for a literal prefix in SQLite's UTF-8 BINARY order. */
function filePrefixUpperBound(prefix: string): string | undefined {
  const points = Array.from(prefix)
  while (points.length) {
    const point = points.pop()!.codePointAt(0)!
    if (point < 0x10ffff) {
      const next = point === 0xd7ff ? 0xe000 : point + 1
      return points.join('') + String.fromCodePoint(next)
    }
  }
}

// =============================================================================
// AdfDatabase Class
// =============================================================================

interface SchemaRow {
  type: string
  name: string
  tbl_name: string
  rootpage: number | null
  sql: string | null
}

/** What a statement resolves to (AdfDatabase.analyzeStatement). */
export interface StatementAnalysis {
  readonly: boolean
  reads: Set<string>
  writes: Set<string>
  usesVirtualTable: boolean
  /** Its bytecode, and the schema it was compiled against. */
  program: Opcode[]
  schema: SchemaRow[]
}

/** Whether a write reads what a copy of its tables answers differently: other tables' definitions and sizes. */
function readsSchema(sql: string, { reads, schema }: StatementAnalysis): boolean {
  // DROP reads sqlite_master by itself.
  if (reads.has('sqlite_master') && !/^\s*drop\b/i.test(sql)) return true
  const views = schema.filter((row) => !row.rootpage && row.sql && sql.toLowerCase().includes(row.tbl_name.toLowerCase()))
  return [sql, ...views.map((row) => row.sql)].some((text) =>
    /sqlite_(sequence|stat)|dbstat|pragma_(?!(table_x?info|index_x?info|index_list|foreign_key_list)\b)/i.test(text!))
}

/** Looks at the outcome of a write before it is committed. Throwing undoes the write. */
export type WriteCheck = (query: (sql: string, params: unknown[]) => unknown[]) => void

/** What became of a write that ran outside this process first (AdfDatabase.executeElsewhere). */
export type DbWriteOutcome = { status: 'ok'; changes: number } | Exclude<DbReadOutcome, { status: 'ok' }>

export class AdfDatabase {
  private db: Database.Database
  private filePath: string
  private closed = false
  private readonly usesUtf8: boolean
  private timerWake: { stamp: string; nextWake?: number } | null = null
  private fileList: { stamp: string; rows: unknown[] } | null = null
  private assistantTokenCache: {
    loop: string
    revision: number
    epoch: number
    dataVersion: number
    rows: AssistantTokenRows
  } | null = null

  /**
   * Per-stream monotonic counters bumped by EVERY adf_loop mutation (append,
   * clear, range delete, seq-list delete — replaceLoop and compaction inserts
   * go through those same primitives). Destructive loop ops compress the
   * transcript OUTSIDE the write transaction and must prove nothing touched
   * their stream across that await; a row-count/max-seq fingerprint cannot see
   * a delete+reinsert of identical seqs with different content (replaceLoop's
   * tool-mismatch repair), so identity of the table state is tracked by these
   * counters instead. Deliberately not persisted: they only have to be unique
   * within the lifetime of one connection, which is exactly the window an
   * awaited compression spans. A rolled-back transaction leaves one bumped —
   * a false "changed" verdict costs one retry and is never unsafe.
   *
   * Per-loop (rather than one global counter) so a side loop's appends do not
   * abort main's in-flight compaction. Guards MUST check `getLoopEpoch()` too:
   * a cross-loop wipe leaves an untouched stream's counter reading its old
   * value (or 0, for a stream never materialized here), which would let that
   * loop commit a summary into an already-emptied table.
   */
  private loopRevisions = new Map<string, number>()

  /** Global adf_loop epoch — bumped only by whole-table / cross-loop ops. */
  private loopEpoch = 0

  private bumpLoopRevision(loop: string): void {
    if (this.assistantTokenCache?.loop === loop) this.assistantTokenCache = null
    this.loopRevisions.set(loop, (this.loopRevisions.get(loop) ?? 0) + 1)
  }

  /** Bump every known stream AND the global epoch. The epoch is the part that
   *  actually closes the hole — a stream with no counter yet reads 0 either
   *  way, so only a value every guard checks can flag it as changed. */
  private bumpAllLoopRevisions(): void {
    this.assistantTokenCache = null
    this.loopEpoch++
    for (const [key, value] of this.loopRevisions) this.loopRevisions.set(key, value + 1)
  }

  /** Current revision of one loop stream — see `loopRevisions`. */
  getLoopRevision(loop: string): number {
    return this.loopRevisions.get(loop) ?? 0
  }

  /** Current cross-loop epoch — see `loopRevisions`. */
  getLoopEpoch(): number {
    return this.loopEpoch
  }

  // Per-file open-connection count. Keyed by canonicalized absolute path so that
  // the foreground + any background agents that open the same .adf share a
  // single refcount. close() only writes the clean-close marker when the last
  // in-process connection for a given file releases, and openFilePaths()
  // exposes the live set so shutdown WAL sweeps can skip open databases.
  private static openCounts = new Map<string, number>()

  private static canonicalKey(filePath: string): string {
    const abs = resolve(filePath)
    // Windows + macOS default filesystems are case-insensitive; Linux ext4 is not.
    return process.platform === 'linux' ? abs : abs.toLowerCase()
  }

  /**
   * Canonical identity of an .adf path, for callers that need to key a
   * per-file map (e.g. AdfWorkspace's destructive-op mutex) the same way the
   * open-connection refcount does — two workspaces opened with differently
   * cased/relative paths must land on the same key.
   */
  static canonicalPathKey(filePath: string): string {
    return AdfDatabase.canonicalKey(filePath)
  }

  private static incrementOpen(filePath: string): void {
    const key = AdfDatabase.canonicalKey(filePath)
    AdfDatabase.openCounts.set(key, (AdfDatabase.openCounts.get(key) ?? 0) + 1)
  }

  /** Returns the remaining open count after decrementing. */
  private static decrementOpen(filePath: string): number {
    const key = AdfDatabase.canonicalKey(filePath)
    const next = (AdfDatabase.openCounts.get(key) ?? 1) - 1
    if (next <= 0) {
      AdfDatabase.openCounts.delete(key)
      return 0
    }
    AdfDatabase.openCounts.set(key, next)
    return next
  }

  /**
   * Canonical paths of every database currently open in THIS process.
   * Shutdown/startup WAL sweeps must pass this as `skipPaths` — an open
   * database's sidecars are live even when it is idle (no busy flag protects
   * it), so the skip-set is the real defense against sweeping a live WAL.
   * Paths are canonicalized with the same rules cleanupOrphanedWalFiles uses,
   * so they compare correctly regardless of caller casing.
   */
  static openFilePaths(): string[] {
    return [...AdfDatabase.openCounts.keys()]
  }

  private registeredMailSearch = false
  /** Reuse the finite set of mailbox queries across pages and search terms. */
  private readonly mailboxStmts = new Map<string, Database.Statement>()

  private readonly stmts: Partial<Record<keyof typeof AdfDatabase.queries, Database.Statement>> = {}

  /** Cached db.transaction wrapper for incrementMeta (built once, not per call). */
  private incrementMetaTxn?: Database.Transaction

  /** Page cap for getLogsAfterId — pollers carry a cursor, so pages catch up. */
  private static readonly MAX_LOGS_AFTER_ID = 5000

  private constructor(db: Database.Database, filePath: string) {
    this.db = db
    this.filePath = filePath
    this.usesUtf8 = db.pragma('encoding', { simple: true }) === 'UTF-8'
    AdfDatabase.incrementOpen(filePath)
    try {
      this.applyPragmas()
      this.prepareStatements()
    } catch (err) {
      // No instance for the caller to close(): give the count back here.
      AdfDatabase.decrementOpen(filePath)
      throw err
    }
  }

  // ===========================================================================
  // Static Factory Methods
  // ===========================================================================

  /** True for SQLITE_BUSY / SQLITE_BUSY_* / SQLITE_LOCKED error codes. */
  private static isBusyError(err: unknown): boolean {
    const code = (err as { code?: unknown } | null)?.code
    return typeof code === 'string' &&
      (code.startsWith('SQLITE_BUSY') || code === 'SQLITE_LOCKED')
  }

  /**
   * The file's schema version: `adf_schema_version`, else the older
   * `schema_version`, else 0. Null when there is no adf_meta table. Reads only.
   */
  private static readSchemaVersion(db: Database.Database): number | null {
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='adf_meta'").get()
    if (!table) return null
    const r = db.prepare("SELECT value FROM adf_meta WHERE key = 'adf_schema_version'").get() as { value: string } | undefined
    const parse = (v: string) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : 0 }
    if (r) return parse(r.value)
    const r2 = db.prepare("SELECT value FROM adf_meta WHERE key = 'schema_version'").get() as { value: string } | undefined
    return r2 ? parse(r2.value) : 0
  }

  /**
   * The schema version open() refuses for this file, or null when it may be
   * opened (and migrated). 1 <= v < 3 is refused. No version at all (0, or
   * unparsable) is refused unless the file has a clone's layout: a clone
   * whose adf_meta was deselected (before clone-fixup restamped the version)
   * has `adf_audit`, `adf_loop.loop` and no `adf_archive`. Null too without
   * an adf_meta table (the v0.2 check reports that). Reads only.
   */
  private static refusedSchemaVersion(db: Database.Database): number | null {
    const sv = AdfDatabase.readSchemaVersion(db)
    if (sv === null) return null
    if (sv > 0 && sv < ADF_OLDEST_MIGRATABLE_SCHEMA_VERSION) return sv
    if (sv > 0) return null
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((t) => t.name))
    const loopCols = tables.has('adf_loop')
      ? new Set((db.prepare('PRAGMA table_info(adf_loop)').all() as Array<{ name: string }>).map((c) => c.name))
      : new Set<string>()
    const cloneShape = tables.has('adf_audit') && !tables.has('adf_archive') && loopCols.has('loop')
    return cloneShape ? null : 0
  }

  /**
   * Attempt to repair a corrupt SQLite database using VACUUM INTO to create
   * a clean copy, then swap it in place. Returns true if repair succeeded.
   */
  private static tryRepair(filePath: string): boolean {
    const backupPath = filePath + '.corrupt'
    const repairedPath = filePath + '.repaired'

    try {
      const corruptDb = new Database(filePath)

      try {
        // VACUUM INTO creates a clean, defragmented copy of the database
        corruptDb.exec(`VACUUM INTO '${repairedPath.replace(/'/g, "''")}'`)
        corruptDb.close()
      } catch {
        corruptDb.close()
        try { unlinkSync(repairedPath) } catch { /* ignore */ }
        return false
      }

      // Swap: corrupt → backup, repaired → original
      renameSync(filePath, backupPath)
      // Move WAL/SHM files with the corrupt backup
      for (const ext of ['-wal', '-shm']) {
        if (existsSync(filePath + ext)) {
          renameSync(filePath + ext, backupPath + ext)
        }
      }
      renameSync(repairedPath, filePath)

      console.log(`[AdfDatabase] Repair succeeded. Corrupt backup at: ${backupPath}`)
      return true
    } catch (error) {
      console.error('[AdfDatabase] Repair failed:', error)
      try { unlinkSync(repairedPath) } catch { /* ignore */ }
      return false
    }
  }

  /**
   * A `.bak` still on disk is the residue of a destructive op (or migration)
   * that FAILED — the success path unlinks it. Overwriting it with the next
   * op's backup would destroy the only copy of the state the user still needs
   * to recover, so it is moved aside under a timestamped name first.
   * Best-effort: if it cannot be moved, the caller still proceeds (the backup
   * write below either overwrites it or fails, both already handled).
   */
  private static staleBackupName(backupPath: string): string {
    return `${backupPath}.${Date.now()}`
  }

  /**
   * Create a backup of the database before a destructive operation.
   *
   * Uses SQLite's online backup API (`db.backup`), NOT a file copy: the copy
   * runs incrementally against a live connection, so autocheckpoints (default
   * wal_autocheckpoint=1000 pages) and the per-workspace 10s checkpoint timer
   * cannot tear it — SQLite restarts the transfer if the source is written
   * mid-backup and the result is always a consistent, self-contained database.
   * A plain `fs.copyFile` of the .adf while the event loop is live has no such
   * guarantee and can produce a corrupt .bak. Incremental transfer also keeps
   * the shared main-process event loop responsive on multi-hundred-MB files.
   */
  static async backupBeforeDestructive(db: Database.Database, filePath: string): Promise<string> {
    const backupPath = filePath + '.bak'
    // An in-memory database has no file to protect; backing it up would write
    // `:memory:.bak` into the process's working directory.
    if (filePath === ':memory:') return backupPath
    try { await fsp.rename(backupPath, AdfDatabase.staleBackupName(backupPath)) } catch { /* none to preserve */ }
    await db.backup(backupPath)
    return backupPath
  }

  /** Synchronous backup — only for `open()`, which cannot await mid-migration.
   *  A file copy is safe HERE and only here: open() runs before any writer of
   *  this connection exists, so nothing can checkpoint underneath it.
   *  `complete`: the checkpoint folded the whole WAL first, so the copy holds
   *  every committed write (a failed open may restore from it).
   *  `reused`: a `.bak` already on disk has the same size and SHA-256 as the
   *  checkpointed file (a migration that failed before and rolled back), so
   *  it is kept as is instead of being moved aside and copied again. The
   *  copy is fsynced. */
  static backupBeforeDestructiveSync(db: Database.Database, filePath: string): { backupPath: string; complete: boolean; reused: boolean } {
    const backupPath = filePath + '.bak'
    let complete = false
    interruptCopies(AdfDatabase.canonicalKey(filePath))
    try {
      const [ck] = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>
      complete = ck?.busy === 0
    } catch { /* BUSY fallback — copy anyway */ }
    if (AdfDatabase.sameFileContent(filePath, backupPath)) return { backupPath, complete, reused: true }
    try { renameSync(backupPath, AdfDatabase.staleBackupName(backupPath)) } catch { /* none to preserve */ }
    copyFileSync(filePath, backupPath)
    AdfDatabase.fsyncFileSync(backupPath)
    return { backupPath, complete, reused: false }
  }

  /** Both files exist with the same size and SHA-256. */
  private static sameFileContent(a: string, b: string): boolean {
    try {
      if (statSync(a).size !== statSync(b).size) return false
      const hash = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex')
      return hash(a) === hash(b)
    } catch {
      return false
    }
  }

  private static fsyncFileSync(path: string): void {
    const fd = openSync(path, 'r+')
    try { fsyncSync(fd) } finally { closeSync(fd) }
  }

  /** POSIX: make a rename in `dir` durable. Windows cannot open a directory for fsync. */
  private static fsyncDirSync(dir: string): void {
    if (process.platform === 'win32') return
    try {
      const fd = openSync(dir, 'r')
      try { fsyncSync(fd) } finally { closeSync(fd) }
    } catch { /* best-effort */ }
  }

  /**
   * After a failure that followed a committed migration (the constructor):
   * put the file back as its pre-migration backup. The `.bak` is kept (it is
   * removed only after a fully successful open). Null when restored, else
   * why not (the caller says so in its error).
   *
   * Only when no other connection can hold the file: none in this process,
   * no -wal left beside it (SQLite removes it at the last close), and an
   * exclusive lock taken with busy_timeout 0. The copy is fsynced before the
   * rename. On POSIX the rename happens while that lock is held, so nothing
   * can open the old file in between (a connection that opened it earlier
   * would have held a lock). On Windows the lock's own handle would block the
   * rename, so the probe closes first: the rename itself then fails while any
   * other program has the file open.
   *
   * Known POSIX residual (tracker §6, W5-H): the probe closes after the
   * rename, and SQLite's close unlinks `<file>-wal` by path. A program that
   * opens the restored file and writes in that window can lose its WAL.
   * Closing first would drop the lock, and better-sqlite3 cannot keep the
   * WAL on close (no SQLITE_FCNTL_PERSIST_WAL), so the window is not closed.
   */
  private static restoreBackupSync(filePath: string): string | null {
    const backupPath = filePath + '.bak'
    if (!existsSync(backupPath)) return 'there is no backup'
    const busy = 'another connection has the file open'
    if (AdfDatabase.openCounts.has(AdfDatabase.canonicalKey(filePath))) return busy
    if (existsSync(`${filePath}-wal`)) return busy
    const restorePath = `${filePath}.restore`
    let probe: Database.Database | null = null
    try {
      copyFileSync(backupPath, restorePath)
      AdfDatabase.fsyncFileSync(restorePath)
      try {
        probe = new Database(filePath, { fileMustExist: true })
        probe.pragma('busy_timeout = 0')
        probe.pragma('locking_mode = EXCLUSIVE')
        probe.exec('BEGIN IMMEDIATE; COMMIT')
      } catch {
        try { probe?.close() } catch { /* ignore */ }
        probe = null
        try { unlinkSync(restorePath) } catch { /* ignore */ }
        return busy
      }
      if (process.platform === 'win32') {
        probe.close()
        probe = null
      }
      try { unlinkSync(`${filePath}-shm`) } catch { /* none, or held */ }
      renameSync(restorePath, filePath)
      AdfDatabase.fsyncDirSync(dirname(filePath))
      return null
    } catch (err) {
      try { unlinkSync(restorePath) } catch { /* ignore */ }
      const code = (err as { code?: unknown } | null)?.code
      return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES' ? busy : `the restore failed (${err instanceof Error ? err.message : String(err)})`
    } finally {
      // POSIX: after the rename. Its (empty) WAL belonged to the old file.
      try { probe?.close() } catch { /* ignore */ }
    }
  }

  /**
   * A failed open(): roll back is the caller's; here the connection is
   * closed, the file is put back from the backup when `restore` (the failure
   * followed a committed migration), and the sidecars this open created are
   * reaped. Returns the sentence to add to the error when the file could not
   * be restored, else null.
   */
  private static abandonOpen(
    db: Database.Database,
    filePath: string,
    opts: { backup: { complete: boolean } | null; restore: boolean; walExistedBeforeOpen: boolean },
  ): string | null {
    try { db.close() } catch { /* may already be closed */ }
    let note: string | null = null
    if (opts.backup && !opts.restore) {
      console.error(`[AdfDatabase] Open failed; the migration was rolled back, the file is unchanged. Backup kept at: ${filePath}.bak`)
    } else if (opts.restore) {
      const why = !opts.backup ? 'there is no backup'
        : !opts.backup.complete ? 'the backup may lack writes another connection had not checkpointed'
        : AdfDatabase.restoreBackupSync(filePath)
      if (why === null) {
        console.error(`[AdfDatabase] Open failed after migrating; restored ${filePath} from its backup, kept at ${filePath}.bak`)
      } else {
        note = `${basename(filePath)} was migrated and could not be put back from its backup because ${why}; the backup is kept at ${filePath}.bak`
        console.error(`[AdfDatabase] ${note}`)
      }
    }
    if (!opts.walExistedBeforeOpen) {
      try { AdfDatabase.reapSidecars(filePath) } catch { /* best-effort */ }
    }
    return note
  }

  /** Remove a transient .bak file after a successful destructive operation. */
  static async removeBackup(filePath: string): Promise<void> {
    try { await fsp.unlink(filePath + '.bak') } catch { /* already gone */ }
  }

  /** Synchronous counterpart to `removeBackup` for the `open()` migration path. */
  static removeBackupSync(filePath: string): void {
    try { unlinkSync(filePath + '.bak') } catch { /* already gone */ }
  }

  /**
   * Safely reap the -wal/-shm sidecars of a single database file, folding any
   * pending WAL frames into the main file first. Cross-platform and safe to
   * run against files another process may have open.
   *
   * Exclusivity mechanism (empirically verified with better-sqlite3 12.x on
   * Windows; the locks are SQLite's own, so behavior is portable):
   *   `busy_timeout=0` + `PRAGMA locking_mode=EXCLUSIVE` + `BEGIN IMMEDIATE`
   *   acquires the file's exclusive lock and throws SQLITE_BUSY *immediately*
   *   if any other connection — this process or another, even one sitting
   *   idle — has executed at least one statement against the file. A foreign
   *   connection that has been opened but has not yet run its first statement
   *   holds no lock and is invisible to this probe (a microsecond-scale
   *   window); that is benign because the residual sidecar unlink happens
   *   while the exclusive lock is still held (POSIX) or fails EBUSY against
   *   an open handle (Windows) — see below. The probe is still strictly
   *   stronger than checking `wal_checkpoint`'s busy flag, which can report 0
   *   while another process holds an idle read connection. Under
   *   locking_mode=EXCLUSIVE the lock is retained after COMMIT, so the
   *   subsequent wal_checkpoint(TRUNCATE) and close() run with the file
   *   provably ours; SQLite itself deletes the -wal on that close. A -shm
   *   that already existed at open is NOT removed by that close on ANY
   *   platform — locking_mode=EXCLUSIVE uses a heap wal-index, so SQLite
   *   never takes ownership of the pre-existing -shm — hence the explicit
   *   residual unlink: pre-close on POSIX (while the exclusive lock still
   *   blocks foreign opens; unlink of our own open files is legal there, and
   *   SQLite's close-time -wal unlink tolerates ENOENT), post-close on
   *   Windows (open files cannot be unlinked, and EBUSY against a foreign
   *   holder makes the late unlink race-safe). locking_mode is per-connection
   *   state and journal_mode stays WAL in the file header, so the database
   *   remains a WAL database throughout.
   *
   * Returns:
   *   'no-sidecars' — nothing to do
   *   'busy'        — open in this process, or another connection (any
   *                   process) holds the file; nothing was touched
   *   'reaped'      — WAL folded into the main file, sidecars removed
   *   'error'       — open/checkpoint/unlink failed; sidecars left in place
   */
  /**
   * True when no other connection holds `filePath`'s write lock: a probe
   * connection takes it with BEGIN IMMEDIATE (waiting at most
   * `busyTimeoutMs`) and gives it back at once. False on SQLITE_BUSY. Lets a
   * background job (the boot envelope sweep) pass over a file another
   * connection is writing instead of blocking in AdfWorkspace.open, which
   * waits up to OPEN_BUSY_TIMEOUT_MS. Other errors throw.
   */
  static writeLockFree(filePath: string, busyTimeoutMs: number): boolean {
    let db: Database.Database | null = null
    try {
      db = new Database(filePath, { fileMustExist: true })
      db.pragma(`busy_timeout = ${Math.max(0, Math.floor(busyTimeoutMs))}`)
      db.exec('BEGIN IMMEDIATE; ROLLBACK')
      return true
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code
      if (typeof code === 'string' && code.startsWith('SQLITE_BUSY')) return false
      throw err
    } finally {
      try { db?.close() } catch { /* ignore */ }
    }
  }

  static reapSidecars(filePath: string): 'reaped' | 'busy' | 'no-sidecars' | 'error' {
    const walPath = `${filePath}-wal`
    const shmPath = `${filePath}-shm`
    if (!existsSync(walPath) && !existsSync(shmPath)) return 'no-sidecars'

    // Fast pre-filter: open in THIS process ⇒ live sidecars, never touch.
    if (AdfDatabase.openCounts.has(AdfDatabase.canonicalKey(filePath))) return 'busy'

    if (!existsSync(filePath)) {
      // Orphaned sidecars — the database itself is gone, nothing to fold.
      try { if (existsSync(walPath)) unlinkSync(walPath) } catch { /* ignore */ }
      try { if (existsSync(shmPath)) unlinkSync(shmPath) } catch { /* ignore */ }
      return existsSync(walPath) || existsSync(shmPath) ? 'error' : 'reaped'
    }

    let db: Database.Database | null = null
    try {
      // fileMustExist: without it this open would CREATE a 4KB stub if the
      // .adf was deleted between the existsSync guard above and here —
      // resurrecting a deleted agent. The race lands in the catch below as
      // SQLITE_CANTOPEN and is treated as the orphaned-sidecars case.
      db = new Database(filePath, { fileMustExist: true })
      db.pragma('busy_timeout = 0')
      db.pragma('locking_mode = EXCLUSIVE')
      // Acquire (and keep) the exclusive file lock; throws SQLITE_BUSY at
      // once if any other active connection exists. See doc comment above.
      db.exec('BEGIN IMMEDIATE; COMMIT')
      db.pragma('wal_checkpoint(TRUNCATE)')
      if (process.platform !== 'win32') {
        // POSIX: unlink residual sidecars BEFORE close, while the exclusive
        // lock still blocks any foreign connection from progressing. A
        // post-close unlink would race a foreign open — POSIX unlink succeeds
        // on open files, so the late unlink could delete a live -shm/-wal out
        // from under the new owner (split-brain). Unlinking files we hold
        // open ourselves is legal, and SQLite's own -wal unlink at close
        // tolerates ENOENT.
        try { if (existsSync(walPath)) unlinkSync(walPath) } catch { /* ignore */ }
        try { if (existsSync(shmPath)) unlinkSync(shmPath) } catch { /* ignore */ }
      }
      db.close()
      db = null
    } catch (err) {
      try { db?.close() } catch { /* ignore */ }
      const code = (err as { code?: unknown } | null)?.code
      const isBusy = typeof code === 'string' &&
        (code.startsWith('SQLITE_BUSY') || code === 'SQLITE_LOCKED')
      if (isBusy) return 'busy'
      if (typeof code === 'string' && code.startsWith('SQLITE_CANTOPEN')) {
        // The .adf vanished after the existsSync guard (deleted agent) —
        // fileMustExist prevented resurrection; just drop the orphans.
        try { if (existsSync(walPath)) unlinkSync(walPath) } catch { /* ignore */ }
        try { if (existsSync(shmPath)) unlinkSync(shmPath) } catch { /* ignore */ }
        return existsSync(walPath) || existsSync(shmPath) ? 'error' : 'reaped'
      }
      return 'error'
    }
    if (process.platform === 'win32') {
      // Windows: residual unlink AFTER close (open files cannot be unlinked,
      // so the POSIX pre-close order is impossible here). Race-safe: a
      // foreign connection that opened in the meantime holds the sidecars
      // open and the unlink fails EBUSY, leaving them alone.
      try { if (existsSync(walPath)) unlinkSync(walPath) } catch { /* ignore */ }
      try { if (existsSync(shmPath)) unlinkSync(shmPath) } catch { /* ignore */ }
    }
    return existsSync(walPath) || existsSync(shmPath) ? 'error' : 'reaped'
  }

  /**
   * Clean up leftover SQLite WAL sidecars in a directory via reapSidecars().
   * Files in `skipPaths` (and any database open in this process) are left
   * untouched; files held by other connections/processes return 'busy' inside
   * reapSidecars and are also left untouched.
   */
  static cleanupOrphanedWalFiles(directory: string, skipPaths?: Set<string> | string[]): void {
    let entries: string[]
    try { entries = readdirSync(directory) } catch { return }

    // Canonicalize the skip-set so callers can pass paths in any casing /
    // relative form (openFilePaths() already returns canonical keys).
    const skip = new Set<string>()
    for (const p of skipPaths ?? []) skip.add(AdfDatabase.canonicalKey(p))

    const adfPaths = new Set<string>()
    for (const entry of entries) {
      if (entry.endsWith('.adf-wal') || entry.endsWith('.adf-shm')) {
        adfPaths.add(join(directory, entry.slice(0, -4))) // strip '-wal' or '-shm'
      }
    }

    for (const adfPath of adfPaths) {
      if (skip.has(AdfDatabase.canonicalKey(adfPath))) continue
      try { AdfDatabase.reapSidecars(adfPath) } catch { /* per-file best-effort */ }
    }
  }

  static open(filePath: string, options?: AdfOpenOptions): AdfDatabase {
    // Capture sidecar state BEFORE the open below replays any WAL.
    const walExistedBeforeOpen = existsSync(`${filePath}-wal`) || existsSync(`${filePath}-shm`)

    // Too old to upgrade: refused before anything below writes to the file
    // (the clean-close marker delete, the backup, the migration, the
    // constructor's pragmas). With a -wal beside the file the check reads
    // through a read-only connection first, which never checkpoints, so a
    // refused file's WAL is not folded into it. A busy read fails as locked;
    // any other error goes on to the integrity check (and its repair), and
    // the authoritative read below refuses the same files: nothing too old
    // is ever migrated.
    if (walExistedBeforeOpen) {
      let ro: Database.Database | null = null
      let refused: number | null = null
      try {
        ro = new Database(filePath, { readonly: true, fileMustExist: true, timeout: OPEN_BUSY_TIMEOUT_MS })
        refused = AdfDatabase.refusedSchemaVersion(ro)
      } catch (err) {
        if (AdfDatabase.isBusyError(err)) throw new AgentFileBusyError(filePath)
      } finally {
        try { ro?.close() } catch { /* ignore */ }
      }
      if (refused !== null) throw new AdfSchemaTooOldError(filePath, refused)
    }

    let db = new Database(filePath, { timeout: OPEN_BUSY_TIMEOUT_MS })
    let needsMigration = false
    /** The pre-migration backup, once taken: removed only after a fully successful open. */
    let backup: { complete: boolean } | null = null
    /** The migration committed: a later failure puts the file back from `backup`. */
    let migrated = false
    /** tryRepair swapped the file: a refusal can no longer say it was not changed. */
    let repaired = false

    if (!walExistedBeforeOpen) {
      let refused: number | null = null
      try {
        refused = AdfDatabase.refusedSchemaVersion(db)
      } catch (err) {
        if (AdfDatabase.isBusyError(err)) {
          db.close()
          throw new AgentFileBusyError(filePath)
        }
      }
      if (refused !== null) {
        // No WAL existed, so closing folds nothing; reap the empty sidecars
        // this read created.
        db.close()
        try { AdfDatabase.reapSidecars(filePath) } catch { /* best-effort */ }
        throw new AdfSchemaTooOldError(filePath, refused)
      }
    }

    // Integrity-check gating invariant:
    //   close() writes the CLEAN_CLOSE_META_KEY marker as its final write before
    //   closing the connection, and open() deletes it once the file is deemed
    //   healthy. Therefore: marker present  ⇒ the previous session closed
    //   cleanly and a full O(file-size) integrity_check is unnecessary.
    //   - marker present + no -wal/-shm sidecar ⇒ run nothing.
    //   - marker present + sidecar present (e.g. a concurrent connection is
    //     live, or close() couldn't unlink) ⇒ cheap `quick_check` safety net.
    //   - marker absent (crash, kill, or file predates this marker) ⇒ full
    //     `integrity_check` with the existing auto-repair path.
    //   - already open in this process ⇒ run nothing: that open vetted the
    //     file, and deleted the marker.
    //   `forceIntegrityCheck: true` (future repair command) always runs the
    //   full check regardless of the marker.
    let integrityMode: 'full' | 'quick' | 'none' = 'full'
    if (options?.forceIntegrityCheck) {
      // full
    } else if (AdfDatabase.openCounts.has(AdfDatabase.canonicalKey(filePath))) {
      integrityMode = 'none'
    } else {
      let closedCleanly = false
      try {
        closedCleanly = !!db.prepare('SELECT value FROM adf_meta WHERE key = ?')
          .get(CLEAN_CLOSE_META_KEY)
      } catch (err) {
        if (AdfDatabase.isBusyError(err)) {
          // Another process holds the file (e.g. a long wal_checkpoint during
          // a sidecar reap outlasting our busy timeout). NOT corruption —
          // falling through would run integrity_check, hit SQLITE_BUSY again,
          // and surface a scary (and wrong) "corrupt" error. Rethrow retryable.
          db.close()
          throw new AgentFileBusyError(filePath)
        }
        // adf_meta unreadable — treat as unclean and let the full check +
        // repair path below sort it out.
        closedCleanly = false
      }
      if (closedCleanly) {
        integrityMode = walExistedBeforeOpen ? 'quick' : 'none'
      }
    }

    // Check database integrity and attempt auto-repair if corrupt
    try {
      const checkPragma = integrityMode === 'quick' ? 'quick_check' : 'integrity_check'
      const result = integrityMode === 'none'
        ? [{ [checkPragma]: 'ok' }]
        : db.pragma(checkPragma) as Array<Record<string, string>>
      const status = result[0]?.[checkPragma]
      if (status !== 'ok') {
        console.warn(`[AdfDatabase] Integrity check failed: ${status}`)
        db.close()

        if (AdfDatabase.tryRepair(filePath)) {
          db = new Database(filePath, { timeout: OPEN_BUSY_TIMEOUT_MS })
          repaired = true
          // Verify repair succeeded
          const recheck = db.pragma('integrity_check') as Array<{ integrity_check: string }>
          if (recheck[0]?.integrity_check !== 'ok') {
            db.close()
            throw new Error(
              `ADF file is corrupt and auto-repair failed. ` +
              `A backup was saved at: ${filePath}.corrupt`
            )
          }
          console.log('[AdfDatabase] Repaired database passed integrity check')
        } else {
          throw new Error(
            `ADF file is corrupt and could not be repaired. ` +
            `Please delete and recreate the file.`
          )
        }
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('ADF file is corrupt')) {
        throw error
      }
      if (AdfDatabase.isBusyError(error)) {
        // Lock contention (concurrent reap/checkpoint elsewhere) — the file
        // is untouched and healthy; entering the repair path would show the
        // user "corrupt and could not be repaired" for a merely-locked file.
        try { db.close() } catch { /* may already be closed */ }
        throw new AgentFileBusyError(filePath)
      }
      // If integrity check itself fails, the DB may be very corrupt
      console.warn('[AdfDatabase] Integrity check threw:', error)
      db.close()

      if (AdfDatabase.tryRepair(filePath)) {
        db = new Database(filePath, { timeout: OPEN_BUSY_TIMEOUT_MS })
        repaired = true
      } else {
        throw new Error(
          `ADF file is corrupt and could not be repaired. ` +
          `Please delete and recreate the file.`
        )
      }
    }

    // Verify this is a v0.2 ADF file
    try {
      const tableCheck = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='adf_meta'"
      ).get() as { name: string } | undefined

      if (!tableCheck) {
        db.close()
        throw new Error(
          'This ADF file does not have the v0.2 schema. ' +
          'Please delete and recreate the file.'
        )
      }

      // The authoritative schema read, before the first write below. It
      // refuses what the pre-check refuses (the pre-check may have failed to
      // read, or tryRepair replaced the file since). A read that fails here
      // fails the open: never migrate a file whose version is unknown.
      let refused: number | null
      try {
        refused = AdfDatabase.refusedSchemaVersion(db)
      } catch (err) {
        if (AdfDatabase.isBusyError(err)) throw new AgentFileBusyError(filePath)
        throw new Error(
          `Cannot read the schema version of ${basename(filePath)}: ${err instanceof Error ? err.message : String(err)}. The file was not migrated.`,
          { cause: err },
        )
      }
      if (refused !== null) {
        throw new AdfSchemaTooOldError(filePath, refused, { unchanged: !walExistedBeforeOpen && !repaired })
      }

      // Before the first write: nothing in the file may act on the runtime's writes,
      // and its config must be one the runtime can use.
      try {
        enforceAdfSchema(db, basename(filePath))
        const row = db.prepare('SELECT config_json FROM adf_config WHERE id = 1').get() as { config_json: string } | undefined
        if (row) readAgentConfig(row.config_json)
      } catch (err) {
        if (AdfDatabase.isBusyError(err)) throw new AgentFileBusyError(filePath)
        throw err
      }

      // File is healthy — clear the clean-close marker so a crash from here on
      // is detected as an unclean shutdown by the next open. close() re-writes
      // the marker as its final write.
      //
      // The first write that every open does: a file another program holds
      // locked fails here, before the backup and the migration. It is not
      // opened without this write, or a crash would pass for a clean close.
      try {
        db.transaction(() => {
          db.prepare('DELETE FROM adf_meta WHERE key = ?').run(CLEAN_CLOSE_META_KEY)
          // Harden identity meta keys: created as 'none' by older runtimes, which
          // let agents overwrite their own DIDs via sys_set_meta. Idempotent.
          try {
            db.prepare(
              "UPDATE adf_meta SET protection = 'readonly' WHERE key IN ('adf_did', 'adf_owner_did', 'adf_runtime_did', 'adf_did_history') AND protection != 'readonly'"
            ).run()
          } catch { /* best-effort */ }
        }).immediate()
        // Make the deletion durable in the MAIN file immediately. Without this
        // the DELETE lives only in the -wal until the next checkpoint (~10s
        // auto), and if the WAL is lost without replay (cross-process sidecar
        // unlink, a sweep, the user copying the bare .adf) the main file would
        // still carry the PREVIOUS session's marker — the next open would then
        // skip integrity checks on a file that silently lost a whole session.
        db.pragma('wal_checkpoint(PASSIVE)')
      } catch (err) {
        if (AdfDatabase.isBusyError(err)) throw new AgentFileBusyError(filePath)
        /* older files may have a readonly adf_meta shape; best-effort */
      }

      // Backup before migrations if schema is outdated. `sv` is the single
      // source of truth for the schema version and is threaded through the
      // migration ladder below (each step bumps it) instead of re-reading
      // adf_meta before every step.
      let sv = AdfDatabase.readSchemaVersion(db) ?? 0
      needsMigration = sv < ADF_LATEST_SCHEMA_VERSION

      if (!needsMigration) {
        // Fast path: schema is current, so every ladder step (including the
        // unconditional legacy backfills — adf_archive drop, adf_loop/adf_files
        // column adds, config strips) already ran during the open that brought
        // the file to the latest version, or the file was created at it.
        //
        // LATENT-SCHEMA TRAP: any future migration or backfill added below
        // MUST bump ADF_LATEST_SCHEMA_VERSION. A ladder step added without the
        // bump is silently skipped here for every file already at the current
        // version — those files would keep their gaps forever, with no error.
        if (sv > ADF_LATEST_SCHEMA_VERSION) {
          // File written by a NEWER runtime: its schema may have shapes this
          // build does not understand. Debug-assert loudly (never throw — the
          // conservative choice is to open read-compatible data, not to brick
          // the file), so downgrade scenarios are visible in logs and dev runs.
          const msg = `[AdfDatabase] Schema version ${sv} is newer than this runtime's ` +
            `v${ADF_LATEST_SCHEMA_VERSION} for ${filePath}. Opening without migration; ` +
            `writes from an older runtime may not maintain newer invariants.`
          if (process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'development') {
            console.assert(false, msg)
          } else {
            console.warn(msg)
          }
        }
        return new AdfDatabase(db, filePath)
      }

      if (needsMigration && !options?.disposable) {
        try {
          const made = AdfDatabase.backupBeforeDestructiveSync(db, filePath)
          backup = made
          console.log(made.reused
            ? `[AdfDatabase] Backup before migration (v${sv} → v${ADF_LATEST_SCHEMA_VERSION}) already on disk, unchanged: ${filePath}.bak`
            : `[AdfDatabase] Backup created before migration (v${sv} → v${ADF_LATEST_SCHEMA_VERSION}): ${filePath}.bak`)
        } catch (e) {
          console.warn('[AdfDatabase] Could not create pre-migration backup:', e)
        }
      }

      // The whole migration (the steps that run for every version and the
      // versioned ladder) is one write transaction: a failure rolls all of it
      // back, and the file stays as the backup has it. The ladder's own
      // db.transaction() blocks nest as savepoints. Nothing below writes a
      // pragma, vacuums or checkpoints.
      db.exec('BEGIN IMMEDIATE')
      // No version but a clone's layout (the authoritative read let it
      // through): a clone made before clone-fixup restamped the version. The
      // version-gated steps never run for it; it is stamped at the end.
      const unversionedClone = sv === 0

      // Migrate adf_loop: add model, tokens, created_at columns if missing
      const cols = db.prepare('PRAGMA table_info(adf_loop)').all() as Array<{ name: string }>
      const colNames = new Set(cols.map(c => c.name))
      if (!colNames.has('created_at')) {
        db.exec('ALTER TABLE adf_loop ADD COLUMN model TEXT')
        db.exec('ALTER TABLE adf_loop ADD COLUMN tokens INTEGER')
        db.exec('ALTER TABLE adf_loop ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0')
      }

      // Migrate: drop old adf_archive table, add adf_audit table if missing
      db.exec('DROP TABLE IF EXISTS adf_archive')
      const auditCheck = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='adf_audit'"
      ).get() as { name: string } | undefined
      if (!auditCheck) {
        db.exec(`
          CREATE TABLE IF NOT EXISTS adf_audit (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            source TEXT NOT NULL,
            start_seq INTEGER,
            end_seq INTEGER,
            ref TEXT,
            entry_count INTEGER NOT NULL,
            size_bytes INTEGER NOT NULL,
            data BLOB NOT NULL,
            created_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_adf_audit_source_start ON adf_audit(source, start_seq);
        `)
      }

      // Migrate adf_files: protected INTEGER → protection TEXT
      const fileCols = db.prepare('PRAGMA table_info(adf_files)').all() as Array<{ name: string }>
      const fileColNames = new Set(fileCols.map(c => c.name))
      if (fileColNames.has('protected') && !fileColNames.has('protection')) {
        db.exec("ALTER TABLE adf_files ADD COLUMN protection TEXT NOT NULL DEFAULT 'none' CHECK(protection IN ('read_only','no_delete','none'))")
        db.exec("UPDATE adf_files SET protection = CASE WHEN protected = 1 THEN 'no_delete' ELSE 'none' END")
        console.log('[AdfDatabase] Migrated adf_files: protected → protection')
      }

      // Migrate config: strip allow_protected_writes from stored config JSON
      try {
        const cfgRow = db.prepare('SELECT config_json FROM adf_config WHERE id = 1').get() as { config_json: string } | undefined
        if (cfgRow) {
          const cfg = JSON.parse(cfgRow.config_json)
          if (cfg.security && 'allow_protected_writes' in cfg.security) {
            delete cfg.security.allow_protected_writes
            db.prepare('UPDATE adf_config SET config_json = ? WHERE id = 1').run(JSON.stringify(cfg))
            console.log('[AdfDatabase] Stripped allow_protected_writes from config')
          }
        }
      } catch { /* config migration is best-effort */ }

      // Migrate schema v3 → v4: unified inbox/outbox schema
      if (sv === 3) {
        db.exec('DROP TABLE IF EXISTS adf_inbox')
        db.exec('DROP TABLE IF EXISTS adf_outbox')
        db.exec(`
          CREATE TABLE IF NOT EXISTS adf_inbox (
            id TEXT PRIMARY KEY,
            sender TEXT NOT NULL,
            sender_name TEXT,
            trace_id TEXT,
            parent_id TEXT,
            intent TEXT,
            payload TEXT NOT NULL,
            attachments TEXT,
            source TEXT NOT NULL DEFAULT 'mesh',
            source_meta TEXT,
            header TEXT,
            signature BLOB,
            sent_at INTEGER,
            received_at INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'unread'
          );
          CREATE INDEX IF NOT EXISTS idx_adf_inbox_status ON adf_inbox(status);
          CREATE INDEX IF NOT EXISTS idx_adf_inbox_received ON adf_inbox(received_at);
          CREATE INDEX IF NOT EXISTS idx_adf_inbox_trace ON adf_inbox(trace_id);
          CREATE INDEX IF NOT EXISTS idx_adf_inbox_source ON adf_inbox(source);

          CREATE TABLE IF NOT EXISTS adf_outbox (
            id TEXT PRIMARY KEY,
            recipient TEXT NOT NULL,
            recipient_name TEXT,
            trace_id TEXT,
            parent_id TEXT,
            intent TEXT,
            payload TEXT NOT NULL,
            attachments TEXT,
            source TEXT NOT NULL DEFAULT 'mesh',
            source_meta TEXT,
            header TEXT,
            signature BLOB,
            created_at INTEGER NOT NULL,
            delivered_at INTEGER,
            status TEXT NOT NULL DEFAULT 'pending'
          );
          CREATE INDEX IF NOT EXISTS idx_adf_outbox_status ON adf_outbox(status);
          CREATE INDEX IF NOT EXISTS idx_adf_outbox_trace ON adf_outbox(trace_id);
        `)
        db.prepare("UPDATE adf_meta SET value = '4' WHERE key = 'schema_version'").run()
        sv = 4
        console.log('[AdfDatabase] Migrated schema v3 → v4 (unified inbox/outbox)')
      }

      // Migrate schema v4 → v5: trigger spec v3, adf_tasks, adf_logs
      if (sv === 4) {
        // Add adf_tasks table
        db.exec(`
          CREATE TABLE IF NOT EXISTS adf_tasks (
            id TEXT PRIMARY KEY,
            tool TEXT NOT NULL,
            args TEXT NOT NULL DEFAULT '{}',
            status TEXT NOT NULL DEFAULT 'pending',
            result TEXT,
            error TEXT,
            created_at INTEGER NOT NULL,
            completed_at INTEGER,
            origin TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_adf_tasks_status ON adf_tasks(status);
        `)
        // Add adf_logs table
        db.exec(`
          CREATE TABLE IF NOT EXISTS adf_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            level TEXT NOT NULL DEFAULT 'info',
            origin TEXT,
            event TEXT,
            target TEXT,
            message TEXT NOT NULL,
            data TEXT,
            created_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_adf_logs_level ON adf_logs(level);
          CREATE INDEX IF NOT EXISTS idx_adf_logs_origin ON adf_logs(origin);
        `)
        // Fix timer scopes: document → system
        db.exec("UPDATE adf_timers SET scope = 'system' WHERE scope = 'document'")

        db.prepare("UPDATE adf_meta SET value = '5' WHERE key = 'schema_version'").run()
        sv = 5
        console.log('[AdfDatabase] Migrated schema v4 → v5 (trigger v3, tasks, logs)')
      }


      // Migrate schema v5 → v6: timer lambda column, scope as JSON array
      if (sv === 5) {
        // Add lambda column to adf_timers
        const timerCols = db.prepare('PRAGMA table_info(adf_timers)').all() as Array<{ name: string }>
        const timerColNames = new Set(timerCols.map(c => c.name))
        if (!timerColNames.has('lambda')) {
          db.exec('ALTER TABLE adf_timers ADD COLUMN lambda TEXT')
        }
        if (!timerColNames.has('warm')) {
          db.exec('ALTER TABLE adf_timers ADD COLUMN warm INTEGER NOT NULL DEFAULT 0')
        }
        // Migrate scope from single string to JSON array
        // e.g. 'agent' → '["agent"]', 'system' → '["system"]'
        const timers = db.prepare('SELECT id, scope FROM adf_timers').all() as Array<{ id: number; scope: string }>
        for (const t of timers) {
          try { JSON.parse(t.scope); continue } catch { /* not JSON yet, migrate */ }
          db.prepare('UPDATE adf_timers SET scope = ? WHERE id = ?').run(JSON.stringify([t.scope]), t.id)
        }
        db.prepare("UPDATE adf_meta SET value = '6' WHERE key = 'schema_version'").run()
        sv = 6
        console.log('[AdfDatabase] Migrated schema v5 → v6 (timer lambda, scope array)')
      }

      // Migrate schema v6 → v7: unified inbox/outbox with DID+address protocol
      if (sv === 6) {
        db.exec('DROP TABLE IF EXISTS adf_inbox')
        db.exec('DROP TABLE IF EXISTS adf_outbox')
        db.exec(`
          CREATE TABLE IF NOT EXISTS adf_inbox (
            id TEXT PRIMARY KEY,
            sender TEXT NOT NULL,
            reply_to TEXT,
            trace_id TEXT,
            parent_id TEXT,
            intent TEXT,
            payload TEXT NOT NULL,
            attachments TEXT,
            source TEXT NOT NULL DEFAULT 'mesh',
            source_meta TEXT,
            header TEXT,
            signature BLOB,
            sent_at INTEGER,
            received_at INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'unread'
          );
          CREATE INDEX IF NOT EXISTS idx_adf_inbox_status ON adf_inbox(status);
          CREATE INDEX IF NOT EXISTS idx_adf_inbox_received ON adf_inbox(received_at);
          CREATE INDEX IF NOT EXISTS idx_adf_inbox_trace ON adf_inbox(trace_id);
          CREATE INDEX IF NOT EXISTS idx_adf_inbox_source ON adf_inbox(source);

          CREATE TABLE IF NOT EXISTS adf_outbox (
            id TEXT PRIMARY KEY,
            recipient TEXT NOT NULL,
            address TEXT NOT NULL DEFAULT '',
            trace_id TEXT,
            parent_id TEXT,
            intent TEXT,
            payload TEXT NOT NULL,
            attachments TEXT,
            source TEXT NOT NULL,
            source_meta TEXT,
            header TEXT,
            signature BLOB,
            status_code INTEGER,
            created_at INTEGER NOT NULL,
            delivered_at INTEGER,
            status TEXT NOT NULL DEFAULT 'pending'
          );
          CREATE INDEX IF NOT EXISTS idx_adf_outbox_status ON adf_outbox(status);
          CREATE INDEX IF NOT EXISTS idx_adf_outbox_trace ON adf_outbox(trace_id);
        `)
        db.prepare("UPDATE adf_meta SET value = '7' WHERE key = 'schema_version'").run()
        sv = 7
        console.log('[AdfDatabase] Migrated schema v6 → v7 (DID+address inbox/outbox)')
      }

      // Migrate schema v7 → v8: ALF envelope inbox/outbox
      if (sv === 7) {
        db.exec('DROP TABLE IF EXISTS adf_inbox')
        db.exec('DROP TABLE IF EXISTS adf_outbox')
        db.exec(`
          CREATE TABLE IF NOT EXISTS adf_inbox (
            id TEXT PRIMARY KEY,
            "from" TEXT NOT NULL,
            "to" TEXT,
            reply_to TEXT,
            network TEXT DEFAULT 'devnet',
            thread_id TEXT,
            parent_id TEXT,
            subject TEXT,
            content TEXT NOT NULL,
            attachments TEXT,
            meta TEXT,
            sender_alias TEXT,
            recipient_alias TEXT,
            source TEXT DEFAULT 'mesh',
            source_context TEXT,
            sent_at INTEGER,
            received_at INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'unread',
            envelope TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_adf_inbox_status ON adf_inbox(status);
          CREATE INDEX IF NOT EXISTS idx_adf_inbox_received ON adf_inbox(received_at);
          CREATE INDEX IF NOT EXISTS idx_adf_inbox_thread ON adf_inbox(thread_id);
          CREATE INDEX IF NOT EXISTS idx_adf_inbox_from ON adf_inbox("from");
          CREATE INDEX IF NOT EXISTS idx_adf_inbox_source ON adf_inbox(source);

          CREATE TABLE IF NOT EXISTS adf_outbox (
            id TEXT PRIMARY KEY,
            "from" TEXT NOT NULL,
            "to" TEXT NOT NULL,
            address TEXT DEFAULT '',
            reply_to TEXT,
            network TEXT DEFAULT 'devnet',
            thread_id TEXT,
            parent_id TEXT,
            subject TEXT,
            content TEXT NOT NULL,
            attachments TEXT,
            meta TEXT,
            sender_alias TEXT,
            recipient_alias TEXT,
            status_code INTEGER,
            created_at INTEGER NOT NULL,
            delivered_at INTEGER,
            status TEXT NOT NULL DEFAULT 'pending',
            envelope TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_adf_outbox_status ON adf_outbox(status);
          CREATE INDEX IF NOT EXISTS idx_adf_outbox_thread ON adf_outbox(thread_id);
        `)
        db.prepare("UPDATE adf_meta SET value = '8' WHERE key = 'schema_version'").run()
        sv = 8
        console.log('[AdfDatabase] Migrated schema v7 → v8 (ALF envelope inbox/outbox)')
      }

      // Migrate schema v8 → v9: adf_peers table
      if (sv === 8) {
        db.exec(`
          CREATE TABLE IF NOT EXISTS adf_peers (
            did TEXT PRIMARY KEY,
            alias TEXT NOT NULL DEFAULT '',
            description TEXT NOT NULL DEFAULT '',
            icon TEXT,
            address TEXT NOT NULL DEFAULT '',
            network TEXT DEFAULT 'devnet',
            public_key TEXT,
            endpoints TEXT,
            mesh_routes TEXT,
            capabilities TEXT,
            source TEXT NOT NULL DEFAULT 'mesh',
            last_seen_at INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            meta TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_adf_peers_alias ON adf_peers(alias);
        `)
        db.prepare("UPDATE adf_meta SET value = '9' WHERE key = 'schema_version'").run()
        sv = 9
        console.log('[AdfDatabase] Migrated schema v8 → v9 (adf_peers)')
      }

      // Migrate schema v9 → v10: AlfMessage inbox/outbox (new columns, envelope→original_message)
      if (sv === 9) {
        db.exec('DROP TABLE IF EXISTS adf_inbox')
        db.exec('DROP TABLE IF EXISTS adf_outbox')
        db.exec(`
          CREATE TABLE IF NOT EXISTS adf_inbox (
            id TEXT PRIMARY KEY,
            message_id TEXT,
            "from" TEXT NOT NULL,
            "to" TEXT,
            reply_to TEXT,
            network TEXT DEFAULT 'devnet',
            thread_id TEXT,
            parent_id TEXT,
            subject TEXT,
            content TEXT NOT NULL,
            content_type TEXT,
            attachments TEXT,
            meta TEXT,
            sender_alias TEXT,
            recipient_alias TEXT,
            owner TEXT,
            card TEXT,
            return_path TEXT,
            source TEXT DEFAULT 'mesh',
            source_context TEXT,
            sent_at INTEGER,
            received_at INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'unread',
            original_message TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_adf_inbox_status ON adf_inbox(status);
          CREATE INDEX IF NOT EXISTS idx_adf_inbox_received ON adf_inbox(received_at);
          CREATE INDEX IF NOT EXISTS idx_adf_inbox_thread ON adf_inbox(thread_id);
          CREATE INDEX IF NOT EXISTS idx_adf_inbox_from ON adf_inbox("from");
          CREATE INDEX IF NOT EXISTS idx_adf_inbox_source ON adf_inbox(source);
          CREATE INDEX IF NOT EXISTS idx_adf_inbox_message_id ON adf_inbox(message_id);

          CREATE TABLE IF NOT EXISTS adf_outbox (
            id TEXT PRIMARY KEY,
            message_id TEXT,
            "from" TEXT NOT NULL,
            "to" TEXT NOT NULL,
            address TEXT DEFAULT '',
            reply_to TEXT,
            network TEXT DEFAULT 'devnet',
            thread_id TEXT,
            parent_id TEXT,
            subject TEXT,
            content TEXT NOT NULL,
            content_type TEXT,
            attachments TEXT,
            meta TEXT,
            sender_alias TEXT,
            recipient_alias TEXT,
            owner TEXT,
            card TEXT,
            return_path TEXT,
            status_code INTEGER,
            created_at INTEGER NOT NULL,
            delivered_at INTEGER,
            status TEXT NOT NULL DEFAULT 'pending',
            original_message TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_adf_outbox_status ON adf_outbox(status);
          CREATE INDEX IF NOT EXISTS idx_adf_outbox_thread ON adf_outbox(thread_id);
          CREATE INDEX IF NOT EXISTS idx_adf_outbox_message_id ON adf_outbox(message_id);
        `)
        db.prepare("UPDATE adf_meta SET value = '10' WHERE key = 'schema_version'").run()
        sv = 10
        console.log('[AdfDatabase] Migrated schema v9 → v10 (AlfMessage inbox/outbox)')
      }

      // Migrate schema v10 → v11: agent card spec update (alias→handle, drop capabilities, add policies/resolution)
      if (sv === 10) {
        const peerCols = db.prepare('PRAGMA table_info(adf_peers)').all() as Array<{ name: string }>
        const colNames = peerCols.map(c => c.name)

        // Rename alias → handle
        if (colNames.includes('alias') && !colNames.includes('handle')) {
          db.exec('ALTER TABLE adf_peers RENAME COLUMN alias TO handle')
        }
        // Add resolution column
        if (!colNames.includes('resolution')) {
          db.exec('ALTER TABLE adf_peers ADD COLUMN resolution TEXT')
        }
        // Add policies column
        if (!colNames.includes('policies')) {
          db.exec('ALTER TABLE adf_peers ADD COLUMN policies TEXT')
        }
        // Drop old index on alias, create new one on handle
        db.exec('DROP INDEX IF EXISTS idx_adf_peers_alias')
        db.exec('CREATE INDEX IF NOT EXISTS idx_adf_peers_handle ON adf_peers(handle)')

        db.prepare("UPDATE adf_meta SET value = '11' WHERE key = 'schema_version'").run()
        sv = 11
        console.log('[AdfDatabase] Migrated schema v10 → v11 (agent card: alias→handle, policies, resolution)')
      }

      // Migrate schema v11 → v12: peers table — add via, trust, capabilities columns
      if (sv === 11) {
        const peerCols12 = db.prepare('PRAGMA table_info(adf_peers)').all() as Array<{ name: string }>
        const colNames12 = peerCols12.map(c => c.name)

        if (!colNames12.includes('via')) {
          db.exec('ALTER TABLE adf_peers ADD COLUMN via TEXT')
        }
        if (!colNames12.includes('trust')) {
          db.exec("ALTER TABLE adf_peers ADD COLUMN trust TEXT NOT NULL DEFAULT 'unknown'")
        }
        if (!colNames12.includes('capabilities')) {
          db.exec('ALTER TABLE adf_peers ADD COLUMN capabilities TEXT')
        }
        db.exec('CREATE INDEX IF NOT EXISTS idx_adf_peers_via ON adf_peers(via)')

        db.prepare("UPDATE adf_meta SET value = '12' WHERE key = 'schema_version'").run()
        sv = 12
        console.log('[AdfDatabase] Migrated schema v11 → v12 (peers: via, trust, capabilities)')
      }

      // Migrate schema v12 → v13: adf_identity code_access column
      if (sv === 12) {
        const idCols = db.prepare('PRAGMA table_info(adf_identity)').all() as Array<{ name: string }>
        if (!idCols.some(c => c.name === 'code_access')) {
          db.exec('ALTER TABLE adf_identity ADD COLUMN code_access INTEGER NOT NULL DEFAULT 0')
        }
        db.prepare("UPDATE adf_meta SET value = '13' WHERE key = 'schema_version'").run()
        sv = 13
        console.log('[AdfDatabase] Migrated schema v12 → v13 (identity: code_access)')
      }

      // Migrate schema v13 → v14: adf_meta key convention + identity_salt/kdf_params move
      if (sv === 13) {
        const getMeta = (k: string) => (db.prepare('SELECT value FROM adf_meta WHERE key = ?').get(k) as { value: string } | undefined)?.value ?? null
        const setMeta = (k: string, v: string) => db.prepare('INSERT OR REPLACE INTO adf_meta (key, value) VALUES (?, ?)').run(k, v)
        const delMeta = (k: string) => db.prepare('DELETE FROM adf_meta WHERE key = ?').run(k)
        const renameMeta = (oldKey: string, newKey: string) => {
          const val = getMeta(oldKey)
          if (val !== null) { setMeta(newKey, val); delMeta(oldKey) }
        }

        db.transaction(() => {
          // Delete redundant format key
          delMeta('format')

          // Rename schema_version → adf_schema_version (with new value)
          delMeta('schema_version')
          setMeta('adf_schema_version', '14')

          // Rename identity keys
          renameMeta('did', 'adf_did')
          renameMeta('owner_did', 'adf_owner_did')
          renameMeta('runtime_did', 'adf_runtime_did')

          // Populate denormalized keys from agent_config
          const cfgRow = db.prepare('SELECT config_json FROM adf_config WHERE id = 1').get() as { config_json: string } | undefined
          if (cfgRow) {
            const cfg = JSON.parse(cfgRow.config_json)
            setMeta('adf_name', cfg.name ?? 'Untitled Agent')
            setMeta('adf_handle', cfg.handle ?? slugify(cfg.name ?? 'untitled-agent'))
            setMeta('adf_parent_did', '')
            setMeta('adf_created_at', cfg.metadata?.created_at ?? new Date().toISOString())
            setMeta('adf_updated_at', cfg.metadata?.updated_at ?? new Date().toISOString())
          }

          // Move identity_salt and identity_kdf_params to adf_identity rows
          const salt = getMeta('identity_salt')
          if (salt) {
            db.prepare("INSERT OR REPLACE INTO adf_identity (purpose, value, encryption_algo, code_access) VALUES (?, ?, 'plain', 0)")
              .run('crypto:kdf:salt', Buffer.from(salt, 'utf-8'))
            delMeta('identity_salt')
          }
          const kdfParams = getMeta('identity_kdf_params')
          if (kdfParams) {
            db.prepare("INSERT OR REPLACE INTO adf_identity (purpose, value, encryption_algo, code_access) VALUES (?, ?, 'plain', 0)")
              .run('crypto:kdf:params', Buffer.from(kdfParams, 'utf-8'))
            delMeta('identity_kdf_params')
          }

          // Default agent key
          setMeta('status', '')
        })()
        sv = 14

        console.log('[AdfDatabase] Migrated schema v13 → v14 (adf_meta key convention)')
      }

      // Migrate schema v14 → v15: adf_meta protection levels
      if (sv === 14) {
        db.transaction(() => {
          db.exec("ALTER TABLE adf_meta ADD COLUMN protection TEXT NOT NULL DEFAULT 'none' CHECK(protection IN ('none','readonly','increment'))")
          db.exec("UPDATE adf_meta SET protection = 'readonly' WHERE key LIKE 'adf_%'")
          db.prepare("UPDATE adf_meta SET value = '15' WHERE key = 'adf_schema_version'").run()
        })()
        sv = 15
        console.log('[AdfDatabase] Migrated schema v14 → v15 (meta protection levels)')
      }

      // Migrate schema v15 → v16: timer locking
      if (sv === 15) {
        db.transaction(() => {
          db.exec('ALTER TABLE adf_timers ADD COLUMN locked INTEGER NOT NULL DEFAULT 0')
          db.prepare("UPDATE adf_meta SET value = '16' WHERE key = 'adf_schema_version'").run()
        })()
        sv = 16
        console.log('[AdfDatabase] Migrated schema v15 → v16 (timer locking)')
      }

      // Migrate schema v16 → v17: file authorization
      if (sv === 16) {
        db.transaction(() => {
          db.exec('ALTER TABLE adf_files ADD COLUMN authorized INTEGER NOT NULL DEFAULT 0')
          db.prepare("UPDATE adf_meta SET value = '17' WHERE key = 'adf_schema_version'").run()
        })()
        sv = 17
        console.log('[AdfDatabase] Migrated schema v16 → v17 (file authorization)')
      }

      // Migrate schema v17 → v18: task-level authorization
      if (sv === 17) {
        db.transaction(() => {
          db.exec('ALTER TABLE adf_tasks ADD COLUMN requires_authorization INTEGER NOT NULL DEFAULT 0')
          db.prepare("UPDATE adf_meta SET value = '18' WHERE key = 'adf_schema_version'").run()
        })()
        sv = 18
        console.log('[AdfDatabase] Migrated schema v17 → v18 (task-level authorization)')
      }

      // Migrate schema v18 → v19: executor-managed tasks (HIL task-native)
      if (sv === 18) {
        db.transaction(() => {
          db.exec('ALTER TABLE adf_tasks ADD COLUMN executor_managed INTEGER NOT NULL DEFAULT 0')
          db.prepare("UPDATE adf_meta SET value = '19' WHERE key = 'adf_schema_version'").run()
        })()
        sv = 19
        console.log('[AdfDatabase] Migrated schema v18 → v19 (executor-managed HIL tasks)')
      }

      // Migrate schema v19 → v20: consolidate require_approval + require_authorized → restricted
      if (sv === 19) {
        db.transaction(() => {
          const cfgRow = db.prepare('SELECT config_json FROM adf_config WHERE id = 1').get() as { config_json: string } | undefined
          if (cfgRow) {
            const cfg = JSON.parse(cfgRow.config_json)
            const gatedMethods: string[] = cfg.security?.require_authorized ?? []

            // Migrate tools: require_approval → restricted, require_authorized items → restricted
            if (Array.isArray(cfg.tools)) {
              for (const tool of cfg.tools) {
                if (tool.require_approval || gatedMethods.includes(tool.name)) {
                  tool.restricted = true
                }
                delete tool.require_approval
              }
            }

            // Migrate code execution methods in require_authorized → restricted_methods
            const ceMethods = new Set(['model_invoke', 'sys_lambda', 'task_resolve', 'loop_inject', 'identity_status', 'get_identity', 'set_identity', 'authorize_file'])
            const restrictedMethods = gatedMethods.filter(m => ceMethods.has(m))
            if (restrictedMethods.length > 0) {
              cfg.code_execution = cfg.code_execution ?? {}
              cfg.code_execution.restricted_methods = restrictedMethods
            }

            // Migrate MCP servers: require_approval → restricted
            if (cfg.mcp?.servers) {
              for (const server of cfg.mcp.servers) {
                if (server.require_approval) {
                  server.restricted = true
                }
                delete server.require_approval
              }
            }

            // Clean up old fields
            if (cfg.security) {
              delete cfg.security.require_authorized
            }

            db.prepare('UPDATE adf_config SET config_json = ? WHERE id = 1').run(JSON.stringify(cfg))
          }
          db.prepare("UPDATE adf_meta SET value = '20' WHERE key = 'adf_schema_version'").run()
        })()
        sv = 20
        console.log('[AdfDatabase] Migrated schema v19 → v20 (consolidated restricted access model)')
      }

      // Migrate schema v20 → v21: remove adf_peers subsystem
      if (sv === 20) {
        db.transaction(() => {
          db.exec('DROP INDEX IF EXISTS idx_adf_peers_handle')
          db.exec('DROP INDEX IF EXISTS idx_adf_peers_via')
          db.exec('DROP TABLE IF EXISTS adf_peers')
          db.prepare("UPDATE adf_meta SET value = '21' WHERE key = 'adf_schema_version'").run()
        })()
        sv = 21
        console.log('[AdfDatabase] Migrated schema v20 → v21 (removed adf_peers subsystem)')
      }

      // Migrate schema v21 → v22: rename canonical document.md → README.md.
      // Only the exact `document.md` is converted; any other `document.*` file is
      // left untouched. Trigger watch globs that targeted `document.*` are repointed.
      if (sv === 21) {
        db.transaction(() => {
          const hasReadme = db.prepare("SELECT 1 FROM adf_files WHERE path = 'README.md' LIMIT 1").get()
          const hasDoc = db.prepare("SELECT 1 FROM adf_files WHERE path = 'document.md' LIMIT 1").get()
          if (hasDoc && !hasReadme) {
            // In-place rename preserves content, no_delete protection, and timestamps.
            db.prepare("UPDATE adf_files SET path = 'README.md' WHERE path = 'document.md'").run()
          }

          // Repoint stored on_file_change watch globs from document.* → README.*
          try {
            const cfgRow = db.prepare('SELECT config_json FROM adf_config WHERE id = 1').get() as { config_json: string } | undefined
            if (cfgRow) {
              const cfg = JSON.parse(cfgRow.config_json)
              const targets = cfg.triggers?.on_file_change?.targets
              if (Array.isArray(targets)) {
                let changed = false
                for (const t of targets) {
                  if (t?.filter?.watch === 'document.*') {
                    t.filter.watch = 'README.*'
                    changed = true
                  }
                }
                if (changed) {
                  db.prepare('UPDATE adf_config SET config_json = ? WHERE id = 1').run(JSON.stringify(cfg))
                }
              }
            }
          } catch { /* trigger glob migration is best-effort */ }

          db.prepare("UPDATE adf_meta SET value = '22' WHERE key = 'adf_schema_version'").run()
        })()
        sv = 22
        console.log('[AdfDatabase] Migrated schema v21 → v22 (document.md → README.md)')
      }

      // Migrate schema v22 → v23: config conformance. Strips removed keys
      // (max_loop_messages; the never-enforced limits.max_loop_rows /
      // limits.max_daily_budget_usd) and folds legacy thinking_budget into
      // the unified reasoning config. One-time replacement for the read-time
      // patches that used to live in getConfig().
      if (sv === 22) {
        db.transaction(() => {
          try {
            const cfgRow = db.prepare('SELECT config_json FROM adf_config WHERE id = 1').get() as { config_json: string } | undefined
            if (cfgRow) {
              const cfg = JSON.parse(cfgRow.config_json)
              let changed = false
              if (cfg.model && 'max_loop_messages' in cfg.model) {
                delete cfg.model.max_loop_messages
                changed = true
              }
              if (cfg.context && 'max_loop_messages' in cfg.context) {
                delete cfg.context.max_loop_messages
                changed = true
              }
              if (cfg.limits && 'max_loop_rows' in cfg.limits) {
                delete cfg.limits.max_loop_rows
                changed = true
              }
              if (cfg.limits && 'max_daily_budget_usd' in cfg.limits) {
                delete cfg.limits.max_daily_budget_usd
                changed = true
              }
              if (cfg.model && !cfg.model.reasoning && cfg.model.thinking_budget > 0) {
                cfg.model.reasoning = { enabled: true, max_tokens: cfg.model.thinking_budget }
                delete cfg.model.thinking_budget
                changed = true
              }
              if (changed) {
                db.prepare('UPDATE adf_config SET config_json = ? WHERE id = 1').run(JSON.stringify(cfg))
              }
            }
          } catch { /* config conformance is best-effort */ }
          db.prepare("UPDATE adf_meta SET value = '23' WHERE key = 'adf_schema_version'").run()
        })()
        sv = 23
        console.log('[AdfDatabase] Migrated schema v22 → v23 (config conformance)')
      }

      // Migrate schema v23 → v24: attestations graduate from the single
      // adf_attestations meta key to a dedicated table (ADF_IDENTITY_SPEC D15).
      // Append-only roles (clone/rotation) must survive the wholesale
      // replacement that the meta-key format performed on re-attest.
      if (sv === 23) {
        db.transaction(() => {
          db.exec(`CREATE TABLE IF NOT EXISTS adf_attestations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            issuer TEXT NOT NULL,
            subject TEXT NOT NULL,
            role TEXT NOT NULL,
            issued_at TEXT NOT NULL,
            expires_at TEXT,
            scope TEXT,
            signature TEXT NOT NULL,
            raw_json TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_adf_attestations_subject ON adf_attestations(subject);`)
          try {
            const metaRow = db.prepare("SELECT value FROM adf_meta WHERE key = 'adf_attestations'").get() as { value: string } | undefined
            if (metaRow?.value) {
              const parsed = JSON.parse(metaRow.value)
              if (Array.isArray(parsed)) {
                const insert = db.prepare(
                  'INSERT INTO adf_attestations (issuer, subject, role, issued_at, expires_at, scope, signature, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
                )
                for (const a of parsed) {
                  if (!a || typeof a !== 'object' || !a.issuer || !a.subject || !a.signature) continue
                  insert.run(a.issuer, a.subject, a.role ?? '', a.issued_at ?? '', a.expires_at ?? null, a.scope ?? null, a.signature, JSON.stringify(a))
                }
              }
            }
            db.prepare("DELETE FROM adf_meta WHERE key = 'adf_attestations'").run()
          } catch { /* attestation copy is best-effort; table exists either way */ }
          db.prepare("UPDATE adf_meta SET value = '24' WHERE key = 'adf_schema_version'").run()
        })()
        sv = 24
        console.log('[AdfDatabase] Migrated schema v23 → v24 (adf_attestations table)')
      }

      // Migrate schema v24 → v25: seed soul.md (voice/identity file, injected
      // via the {{soul.md}} placeholder) into agents created before it existed.
      if (sv === 24) {
        db.transaction(() => {
          const soulNow = new Date().toISOString()
          const soulBuf = Buffer.from(DEFAULT_SOUL_CONTENT)
          db.prepare(
            `INSERT INTO adf_files (path, content, mime_type, size, protection, authorized, created_at, updated_at)
             SELECT 'soul.md', ?, 'text/markdown', ?, 'no_delete', 0, ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM adf_files WHERE path = 'soul.md')`
          ).run(soulBuf, soulBuf.length, soulNow, soulNow)
          db.prepare("UPDATE adf_meta SET value = '25' WHERE key = 'adf_schema_version'").run()
        })()
        sv = 25
        console.log('[AdfDatabase] Migrated schema v24 → v25 (soul.md seed)')
      }

      // Migrate schema v25 → v26: completed timers are kept with an expired
      // flag instead of being deleted, so users and agents can see past timers.
      const sv26 = db.prepare("SELECT value FROM adf_meta WHERE key = 'adf_schema_version'").get() as { value: string } | undefined
      if (sv26?.value === '25') {
        db.transaction(() => {
          // Files created from current SCHEMA_SQL already have the column even
          // when their recorded version predates v26 (e.g. migration fixtures).
          const timerCols = db.prepare('PRAGMA table_info(adf_timers)').all() as Array<{ name: string }>
          if (!timerCols.some(col => col.name === 'expired')) {
            db.exec('ALTER TABLE adf_timers ADD COLUMN expired INTEGER NOT NULL DEFAULT 0')
          }
          db.prepare("UPDATE adf_meta SET value = '26' WHERE key = 'adf_schema_version'").run()
        })()
        console.log('[AdfDatabase] Migrated schema v25 → v26 (timer expired flag)')
      }

      // Migrate schema v26 → v27: persist HIL approval metadata on the task row
      // (adf_tasks.approval_meta JSON) so on_task_create lambdas, the tasks
      // panel, and post-restart reads can see what an approval is FOR, not just
      // the tool+args. Nullable — only pending_approval tasks carry it.
      const sv27 = db.prepare("SELECT value FROM adf_meta WHERE key = 'adf_schema_version'").get() as { value: string } | undefined
      if (sv27?.value === '26') {
        db.transaction(() => {
          const taskCols = db.prepare('PRAGMA table_info(adf_tasks)').all() as Array<{ name: string }>
          if (!taskCols.some(col => col.name === 'approval_meta')) {
            db.exec('ALTER TABLE adf_tasks ADD COLUMN approval_meta TEXT')
          }
          db.prepare("UPDATE adf_meta SET value = '27' WHERE key = 'adf_schema_version'").run()
        })()
        console.log('[AdfDatabase] Migrated schema v26 → v27 (task approval_meta)')
      }

      // Migrate schema v27 → v28: seq-stable memory groundwork.
      //  1. adf_loop gains nullable `ord` (position override for compaction
      //     summaries; ordering key becomes COALESCE(ord, seq), seq).
      //  2. adf_audit rebuild: start_at/end_at (redundant — entries carry
      //     created_at inside the blobs) are replaced by seq-range columns
      //     (start_seq/end_seq) plus a per-item ref (message id / file path),
      //     making the audit trail addressable by [S<seq>] citations.
      //  3. Best-effort JS backfill of the new columns from the existing
      //     brotli blobs (per-row try/catch; a corrupt blob leaves NULLs).
      const sv28 = db.prepare("SELECT value FROM adf_meta WHERE key = 'adf_schema_version'").get() as { value: string } | undefined
      if (sv28?.value === '27') {
        db.transaction(() => {
          // 1. adf_loop.ord (files created from current SCHEMA_SQL already have it)
          const loopCols28 = db.prepare('PRAGMA table_info(adf_loop)').all() as Array<{ name: string }>
          if (!loopCols28.some(col => col.name === 'ord')) {
            db.exec('ALTER TABLE adf_loop ADD COLUMN ord INTEGER')
          }

          // 2. adf_audit rebuild (only when the table still has the old shape)
          const auditCols28 = db.prepare('PRAGMA table_info(adf_audit)').all() as Array<{ name: string }>
          if (auditCols28.some(col => col.name === 'start_at')) {
            db.exec(`
              CREATE TABLE adf_audit_new (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                source TEXT NOT NULL,
                start_seq INTEGER,
                end_seq INTEGER,
                ref TEXT,
                entry_count INTEGER NOT NULL,
                size_bytes INTEGER NOT NULL,
                data BLOB NOT NULL,
                created_at INTEGER NOT NULL
              );
            `)
            // Explicit-id copy keeps ids (and thus sqlite_sequence) correct.
            db.exec(`
              INSERT INTO adf_audit_new (id, source, entry_count, size_bytes, data, created_at)
              SELECT id, source, entry_count, size_bytes, data, created_at FROM adf_audit;
              DROP TABLE adf_audit;
              ALTER TABLE adf_audit_new RENAME TO adf_audit;
            `)
            db.exec('CREATE INDEX IF NOT EXISTS idx_adf_audit_source_start ON adf_audit(source, start_seq)')

            // 3. Backfill from blobs. `loop` blobs are arrays of loop entries
            // (seq-carrying); `inbox_message`/`outbox_message` blobs are one
            // ALF message object (ref = its id); `file` blobs are one snapshot
            // object (ref = its path). Legacy batch `inbox`/`outbox` rows stay
            // NULL — those sources are legacy-read-only from v28 on. Newest
            // first: they are the rows to have when the budget runs out.
            const backfillRows = db.prepare(
              "SELECT id, source FROM adf_audit WHERE source IN ('loop', 'inbox_message', 'outbox_message', 'file') ORDER BY id DESC"
            ).all() as Array<{ id: number; source: string }>
            const readBlob = db.prepare('SELECT data FROM adf_audit WHERE id = ?')
            const setSeqRange = db.prepare('UPDATE adf_audit SET start_seq = ?, end_seq = ? WHERE id = ?')
            const setRef = db.prepare('UPDATE adf_audit SET ref = ? WHERE id = ?')
            // Outside the per-row try/catch: the blobs may come from an
            // imported file, and a vulnerable decoder must fail the migration
            // rather than be fed them.
            if (backfillRows.length > 0) assertSafeBrotliRuntime()
            const backfillDeadline = Date.now() + AUDIT_BACKFILL_BUDGET_MS
            for (const row of backfillRows) {
              if (Date.now() > backfillDeadline) {
                console.warn(`[AdfDatabase] Stopped the audit backfill of ${basename(filePath)} after ${AUDIT_BACKFILL_BUDGET_MS} ms; the remaining rows keep empty seq/ref columns`)
                break
              }
              try {
                const { data } = readBlob.get(row.id) as { data: Buffer }
                const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
                const obj = JSON.parse(brotliDecompressSync(buf, { maxOutputLength: ARCHIVE_MAX_SNAPSHOT_BYTES }).toString('utf-8')) as unknown
                if (row.source === 'loop' && Array.isArray(obj) && obj.length > 0) {
                  const first = obj[0] as { seq?: number }
                  const last = obj[obj.length - 1] as { seq?: number }
                  if (typeof first?.seq === 'number' && typeof last?.seq === 'number') {
                    setSeqRange.run(first.seq, last.seq, row.id)
                  }
                } else if ((row.source === 'inbox_message' || row.source === 'outbox_message') && obj && typeof obj === 'object') {
                  const id = (obj as { id?: unknown }).id
                  if (typeof id === 'string' && id) setRef.run(id, row.id)
                } else if (row.source === 'file' && obj && typeof obj === 'object') {
                  const path = (obj as { path?: unknown }).path
                  if (typeof path === 'string' && path) setRef.run(path, row.id)
                }
              } catch { /* corrupt or oversized blob → columns stay NULL */ }
            }
          }

          // Seed the mind wiki: mind/log.md for agents created before it
          // existed, and the mind.md index skeleton — but only when the
          // existing mind.md is empty/whitespace (never clobber a lived-in
          // mind).
          const mindNow = new Date().toISOString()
          const mindLogBuf = Buffer.from(DEFAULT_MIND_LOG_CONTENT)
          db.prepare(
            `INSERT INTO adf_files (path, content, mime_type, size, protection, authorized, created_at, updated_at)
             SELECT 'mind/log.md', ?, 'text/markdown', ?, 'no_delete', 0, ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM adf_files WHERE path = 'mind/log.md')`
          ).run(mindLogBuf, mindLogBuf.length, mindNow, mindNow)
          // Whitespace check in JS — SQLite TRIM strips spaces only, so a
          // mind.md holding just "\n" (or a BOM) would dodge a SQL-side guard.
          // JS trim() covers \n\r\t and U+FEFF.
          const mindRow = db.prepare("SELECT content FROM adf_files WHERE path = 'mind.md'").get() as { content: Buffer } | undefined
          const mindText = mindRow ? mindRow.content.toString('utf-8') : null
          if (mindText !== null && mindText.trim() === '') {
            const mindBuf = Buffer.from(DEFAULT_MIND_CONTENT)
            db.prepare(
              `UPDATE adf_files SET content = ?, size = ?, updated_at = ? WHERE path = 'mind.md'`
            ).run(mindBuf, mindBuf.length, mindNow)
          }

          db.prepare("UPDATE adf_meta SET value = '28' WHERE key = 'adf_schema_version'").run()
        })()
        console.log('[AdfDatabase] Migrated schema v27 → v28 (loop ord + seq-addressable audit)')
      }

      // Migrate schema v28 → v29: agent loops (named cognition streams).
      //  1. adf_loop gains `loop` (NOT NULL DEFAULT 'main') + a (loop, seq)
      //     index — existing rows backfill to 'main' via the column default, so
      //     a pre-loops agent's whole transcript stays its main stream.
      //  2. adf_timers/adf_logs/adf_tasks gain a NULLABLE `loop` — NULL means
      //     "not attributable to a loop" (system/mcp/adapter origins), which is
      //     exactly what every pre-v29 row is.
      const sv29 = db.prepare("SELECT value FROM adf_meta WHERE key = 'adf_schema_version'").get() as { value: string } | undefined
      if (sv29?.value === '28') {
        db.transaction(() => {
          // Files created from current SCHEMA_SQL already carry these columns
          // even when their recorded version predates v29 (migration fixtures).
          const addLoopColumn = (table: string, ddl: string): void => {
            const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
            if (!cols.some(col => col.name === 'loop')) db.exec(ddl)
          }
          addLoopColumn('adf_loop', "ALTER TABLE adf_loop ADD COLUMN loop TEXT NOT NULL DEFAULT 'main'")
          addLoopColumn('adf_timers', 'ALTER TABLE adf_timers ADD COLUMN loop TEXT')
          addLoopColumn('adf_logs', 'ALTER TABLE adf_logs ADD COLUMN loop TEXT')
          addLoopColumn('adf_tasks', 'ALTER TABLE adf_tasks ADD COLUMN loop TEXT')
          db.exec('CREATE INDEX IF NOT EXISTS idx_adf_loop_loop_seq ON adf_loop(loop, seq)')
          // Expression index serving the COALESCE(ord, seq), seq display order —
          // see SCHEMA_SQL note. Avoids the per-read TEMP B-TREE sort.
          db.exec('CREATE INDEX IF NOT EXISTS idx_adf_loop_stream ON adf_loop(loop, COALESCE(ord, seq), seq)')

          db.prepare("UPDATE adf_meta SET value = '29' WHERE key = 'adf_schema_version'").run()
        })()
        console.log('[AdfDatabase] Migrated schema v28 → v29 (per-loop streams)')
      }

      // Migrate schema v29 → v30: `bare_prompt` no longer implies "no per-turn
      // dynamic instructions" — the four `context.dynamic_instructions`
      // checkboxes are their only gate now. An agent that was already bare
      // used to get none, so tick all four off to keep its behaviour
      // byte-identical; the owner re-enables any of them from the panel.
      const sv30 = db.prepare("SELECT value FROM adf_meta WHERE key = 'adf_schema_version'").get() as { value: string } | undefined
      if (sv30?.value === '29') {
        db.transaction(() => {
          const cfgRow30 = db.prepare('SELECT config_json FROM adf_config WHERE id = 1').get() as { config_json: string } | undefined
          if (cfgRow30) {
            const cfg30 = JSON.parse(cfgRow30.config_json)
            if (cfg30?.bare_prompt === true) {
              cfg30.context = {
                ...(cfg30.context ?? {}),
                dynamic_instructions: {
                  inbox_hints: false,
                  context_warning: false,
                  idle_reminder: false,
                  mesh_updates: false
                }
              }
              db.prepare('UPDATE adf_config SET config_json = ? WHERE id = 1').run(JSON.stringify(cfg30))
            }
          }
          db.prepare("UPDATE adf_meta SET value = '30' WHERE key = 'adf_schema_version'").run()
        })()
        console.log('[AdfDatabase] Migrated schema v29 → v30 (bare_prompt no longer gates dynamic instructions)')
      }

      // Migrate schema v30 → v31: every agent owns its avatar. Files created
      // before `create()` seeded one showed a robot in the header and an
      // id-picked emoji in the tree and on the fleet map; storing the same
      // pick in `config.icon` makes every surface read one value, and the
      // owner can change it from the config panel like any other icon.
      const sv31 = db.prepare("SELECT value FROM adf_meta WHERE key = 'adf_schema_version'").get() as { value: string } | undefined
      if (sv31?.value === '30') {
        db.transaction(() => {
          const cfgRow31 = db.prepare('SELECT config_json FROM adf_config WHERE id = 1').get() as { config_json: string } | undefined
          if (cfgRow31) {
            const cfg31 = JSON.parse(cfgRow31.config_json)
            if (!cfg31?.icon && typeof cfg31?.id === 'string' && cfg31.id) {
              cfg31.icon = pickAgentIcon(cfg31.id)
              db.prepare('UPDATE adf_config SET config_json = ? WHERE id = 1').run(JSON.stringify(cfg31))
            }
          }
          db.prepare("UPDATE adf_meta SET value = '31' WHERE key = 'adf_schema_version'").run()
        })()
        console.log('[AdfDatabase] Migrated schema v30 → v31 (icon seed)')
      }

      // Migrate schema v31 → v32: index adf_outbox(created_at). Every outbox
      // read orders by created_at, so without the index each one sorts the
      // whole table in a TEMP B-TREE.
      const sv32 = db.prepare("SELECT value FROM adf_meta WHERE key = 'adf_schema_version'").get() as { value: string } | undefined
      if (sv32?.value === '31') {
        db.transaction(() => {
          db.exec('CREATE INDEX IF NOT EXISTS idx_adf_outbox_created ON adf_outbox(created_at)')
          db.prepare("UPDATE adf_meta SET value = '32' WHERE key = 'adf_schema_version'").run()
        })()
        console.log('[AdfDatabase] Migrated schema v31 → v32 (outbox created_at index)')
      }

      // Ensure the per-loop stream index exists regardless of version history:
      // files migrated to v29 by an earlier build of this branch (before the
      // index was added) skip the v28→v29 step, so a version-gated create can't
      // reach them. CREATE INDEX IF NOT EXISTS is idempotent and near-free.
      try {
        db.exec('CREATE INDEX IF NOT EXISTS idx_adf_loop_stream ON adf_loop(loop, COALESCE(ord, seq), seq)')
      } catch { /* best-effort */ }

      // Harden identity meta keys: created as 'none' by older runtimes, which
      // let agents overwrite their own DIDs via sys_set_meta. Idempotent.
      try {
        db.prepare(
          "UPDATE adf_meta SET protection = 'readonly' WHERE key IN ('adf_did', 'adf_owner_did', 'adf_runtime_did', 'adf_did_history') AND protection != 'readonly'"
        ).run()
      } catch { /* best-effort */ }

      // Migrate container_exec → compute_exec in tool declarations
      try {
        const cfgRowCE = db.prepare('SELECT config_json FROM adf_config WHERE id = 1').get() as { config_json: string } | undefined
        if (cfgRowCE) {
          const cfgCE = JSON.parse(cfgRowCE.config_json)
          const ceIdx = cfgCE.tools?.findIndex((t: { name: string }) => t.name === 'container_exec')
          if (ceIdx >= 0) {
            cfgCE.tools[ceIdx].name = 'compute_exec'
            db.prepare('UPDATE adf_config SET config_json = ? WHERE id = 1').run(JSON.stringify(cfgCE))
            console.log('[AdfDatabase] Migrated container_exec → compute_exec')
          }
        }
      } catch { /* best-effort */ }

      // Migrate legacy v1 trigger config shape to v3
      try {
        const cfgRow2 = db.prepare('SELECT config_json FROM adf_config WHERE id = 1').get() as { config_json: string } | undefined
        if (cfgRow2) {
          const cfg = JSON.parse(cfgRow2.config_json)
          if (cfg.triggers && (cfg.triggers.document || cfg.triggers.agent)) {
            cfg.triggers = {
              on_inbox: { enabled: true, targets: [{ scope: 'agent', interval_ms: 30000 }] },
              on_outbox: { enabled: false, targets: [] },
              on_file_change: { enabled: true, targets: [{ scope: 'agent', filter: { watch: 'README.*' }, debounce_ms: 2000 }] },
              on_chat: { enabled: true, targets: [{ scope: 'agent' }] },
              on_timer: { enabled: true, targets: [{ scope: 'system' }, { scope: 'agent' }] },
              on_tool_call: { enabled: false, targets: [] },
              on_task_complete: { enabled: false, targets: [] }
            }
            db.prepare('UPDATE adf_config SET config_json = ? WHERE id = 1').run(JSON.stringify(cfg))
            console.log('[AdfDatabase] Migrated trigger config v1 → v3')
          }
        }
      } catch { /* trigger migration is best-effort */ }

      // A statement error SQLite answers with a rollback of the whole
      // transaction (SQLITE_FULL, IOERR, BUSY) inside a best-effort step
      // would have left the rest running in autocommit: fail instead.
      if (!db.inTransaction) throw new Error(`The migration of ${basename(filePath)} was rolled back by SQLite.`)
      if (unversionedClone) {
        // Stamped latest, so the next open takes the fast path instead of a
        // backup copy and this migration again.
        db.prepare("INSERT INTO adf_meta (key, value, protection) VALUES ('adf_schema_version', ?, 'readonly') ON CONFLICT(key) DO UPDATE SET value = excluded.value, protection = 'readonly'")
          .run(String(ADF_LATEST_SCHEMA_VERSION))
        console.log(`[AdfDatabase] Stamped schema v${ADF_LATEST_SCHEMA_VERSION} on an unversioned clone: ${filePath}`)
      }
      db.exec('COMMIT')
      migrated = true
    } catch (error) {
      if (db.inTransaction) {
        try { db.exec('ROLLBACK') } catch { /* closing rolls back too */ }
      }
      AdfDatabase.abandonOpen(db, filePath, { backup, restore: false, walExistedBeforeOpen })
      throw AdfDatabase.isBusyError(error) ? new AgentFileBusyError(filePath) : error
    }

    // The constructor's statements can still fail (a shape no step fixed),
    // after the migration committed: the file is put back from the backup
    // when that can be done safely, and the backup is removed only once the
    // whole open succeeded.
    let opened: AdfDatabase
    try {
      opened = new AdfDatabase(db, filePath)
    } catch (error) {
      const note = AdfDatabase.abandonOpen(db, filePath, { backup, restore: migrated && !options?.disposable, walExistedBeforeOpen })
      if (note) throw new Error(`${error instanceof Error ? error.message : String(error)}. ${note}`, { cause: error })
      throw AdfDatabase.isBusyError(error) ? new AgentFileBusyError(filePath) : error
    }
    if (backup) AdfDatabase.removeBackupSync(filePath)
    return opened
  }

  /**
   * Create a new ADF without replacing an existing destination.
   *
   * The exclusive `wx` open is the creation arbiter: it is intentionally
   * retained even though the existence check below is useful for a friendly
   * error.  The destination is initialized in place, matching the historical
   * visibility/crash semantics (a creator crash can leave an incomplete
   * destination for the existing orphan/recovery lifecycle).  This is a
   * collision fix, not an atomic-publication protocol.
   */
  static create(
    filePath: string,
    options: CreateAgentOptions
  ): AdfDatabase {
    // SQLite's named in-memory database is intentionally not a filesystem
    // creation and cannot participate in the exclusive path protocol.
    if (filePath === ':memory:') {
      return AdfDatabase.createInPlace(filePath, options)
    }

    let reservationFd: number | null = null
    let owner: { dev: number; ino: number } | null = null

    const sameOwnedDestination = (): boolean => {
      if (!owner) return false
      try {
        const stat = lstatSync(filePath)
        return stat.dev === owner.dev && stat.ino === owner.ino
      } catch {
        return false
      }
    }

    const cleanupOwnedDestination = (cause: unknown): Error | null => {
      // Best-effort ownership guard only: lstat followed by unlink is not an
      // atomic filesystem operation. If the identity no longer matches, leave
      // the path alone; an external replacement can still slip between the
      // check and unlink on filesystems without a compare-and-delete primitive.
      if (!sameOwnedDestination()) return null

      // Do not unlink sidecars here. Once the DB connection is closed, any
      // remaining WAL/SHM belongs to the established orphan-sidecar lifecycle;
      // a reader or another creator may have opened the visible destination
      // meanwhile, and a name-only unlink could delete its files. Reaping is
      // deliberately deferred to `reapSidecars`/directory cleanup.
      const cleanupErrors: string[] = []
      if (sameOwnedDestination()) {
        try {
          // The preceding identity check narrows cleanup to our inode, but
          // cannot make this unlink atomic against an arbitrary replacer.
          unlinkSync(filePath)
        } catch (error) {
          cleanupErrors.push(`${filePath}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      if (cleanupErrors.length === 0) return null
      const original = cause instanceof Error ? cause.message : String(cause)
      return new Error(`${original}; creation cleanup failed: ${cleanupErrors.join('; ')}`)
    }

    try {
      // An absent destination with WAL/SHM is an orphan from an earlier
      // attempt. Reuse the established, lock-aware reaper instead of making
      // creation a permanent failure or deleting sidecars blindly.
      if (!existsSync(filePath) &&
          (existsSync(`${filePath}-wal`) || existsSync(`${filePath}-shm`))) {
        const reaped = AdfDatabase.reapSidecars(filePath)
        if (reaped === 'busy' || reaped === 'error') {
          throw new Error(`Cannot safely reap ADF sidecars for ${filePath} (${reaped})`)
        }
      }

      // This preflight only improves the error message. `openSync('wx')`
      // below remains the sole race-safe no-replace decision.
      try {
        reservationFd = openSync(filePath, 'wx')
      } catch (error) {
        const code = (error as { code?: unknown }).code
        if (code === 'EEXIST') {
          throw new Error(`ADF file already exists: ${filePath}`)
        }
        throw error
      }
      const reserved = fstatSync(reservationFd)
      owner = { dev: reserved.dev, ino: reserved.ino }
      closeSync(reservationFd)
      reservationFd = null

      // Direct initialization is the historical create path. The checkpoint,
      // close, and reopen sequence belonged only to the removed hard-link
      // publication experiment; returning this handle preserves baseline
      // visibility and avoids a redundant full open/integrity pass.
      return AdfDatabase.createInPlace(filePath, options)
    } catch (error) {
      if (reservationFd !== null) {
        try { closeSync(reservationFd) } catch { /* preserve creation error */ }
        reservationFd = null
      }
      const cleanupError = cleanupOwnedDestination(error)
      if (cleanupError) throw cleanupError
      throw error
    }
  }

  private static createInPlace(
    filePath: string,
    options: CreateAgentOptions
  ): AdfDatabase {
    const db = new Database(filePath)
    let adfDb: AdfDatabase | null = null
    try {
      // One transaction: on its own, each statement is flushed to disk separately.
      db.transaction(() => db.exec(SCHEMA_SQL))()

      adfDb = new AdfDatabase(db, filePath)

      // Set meta values
      const now = new Date().toISOString()
      adfDb.setMeta('adf_version', '0.2', 'readonly')
      adfDb.setMeta('adf_schema_version', String(ADF_LATEST_SCHEMA_VERSION), 'readonly')

      const agentId = _nanoid(12)

      // Order: code defaults -> Studio's "Agent template" (settings.agentTemplate)
      // -> explicit options. Only user-initiated creation from Studio passes a
      // template (see CreateAgentOptions.template); every other caller —
      // sys_create_adf children, the headless harness — gets the bare code
      // defaults, where instructions stay empty unless the caller supplies them.
      // mergeAgentTemplate clones, so nothing below aliases the shared defaults.
      const base = mergeAgentTemplate(DEFAULT_AGENT_CONFIG, options.template)

      // Merge tools: if caller provided overrides, apply them on top of the base list
      let tools = [...base.tools]
      if (options.tools) {
        const overrideMap = new Map(options.tools.map(t => [t.name, t]))
        tools = tools.map(t => overrideMap.has(t.name) ? { ...t, ...overrideMap.get(t.name)! } : t)
        // Add any tools not in defaults (e.g. custom tool declarations)
        for (const t of options.tools) {
          if (!tools.some(dt => dt.name === t.name)) {
            tools.push({ visible: true, ...t })
          }
        }
      }

      // Merge triggers: spread per trigger type from defaults, override with provided
      const mergedTriggers: TriggersConfigV3 = { ...base.triggers }
      if (options.triggers) {
        for (const key of Object.keys(options.triggers) as TriggerTypeV3[]) {
          const override = options.triggers[key]
          if (override) {
            mergedTriggers[key] = override
          }
        }
      }

      const config: AgentConfig = {
        // Template-only sections with no explicit option (recovery, loops,
        // stream bindings, umbilical, prompt flags, ...) ride along here.
        ...base,
        adf_version: '0.2',
        id: agentId,
        name: options.name,
        description: options.description || '',
        icon: options.icon || base.icon || pickAgentIcon(agentId),
        ...(options.handle ? { handle: options.handle } : {}),
        state: options.start_in_state ?? base.start_in_state ?? base.state,
        start_in_state: options.start_in_state ?? base.start_in_state,
        autonomous: options.autonomous ?? base.autonomous,
        autostart: options.autostart ?? base.autostart ?? false,
        model: { ...base.model, ...options.model },
        instructions: options.instructions || base.instructions,
        context: {
          ...base.context,
          ...options.context,
          audit: { ...AUDIT_DEFAULTS, ...effectiveAudit(base), ...effectiveAudit(options) },
          dynamic_instructions: { ...base.context.dynamic_instructions, ...options.context?.dynamic_instructions }
        },
        tools,
        triggers: mergedTriggers,
        security: { ...base.security, ...options.security },
        limits: { ...base.limits, ...options.limits },
        messaging: { ...base.messaging, ...options.messaging },
        audit: { ...base.audit, ...options.audit },
        pre_llm_hook: options.pre_llm_hook ?? base.pre_llm_hook,
        commands: options.commands ?? base.commands,
        code_execution: { ...base.code_execution, ...options.code_execution },
        compute: { ...base.compute },
        logging: { ...base.logging, ...options.logging },
        mcp: options.mcp ?? base.mcp,
        adapters: { ...base.adapters, ...options.adapters },
        serving: options.serving ?? base.serving,
        ws_connections: options.ws_connections ?? base.ws_connections ?? [],
        providers: options.providers ?? base.providers ?? [],
        // Union, not replace: defensive even though AGENT_DEFAULTS.locked_fields
        // is now [] — the dangerous capability locks (security.allow_local_fetch,
        // stream_bind) live in code (DEFAULT_LOCKED_PATHS in
        // sys-update-config.tool.ts), not in this default, so they're enforced
        // uniformly regardless of what this union produces. This still unions
        // any future/non-empty defaults with caller-supplied locks correctly.
        locked_fields: Array.from(new Set([...(base.locked_fields ?? []), ...(options.locked_fields ?? [])])),
        card: options.card ?? base.card,
        metadata: {
          created_at: now,
          updated_at: now,
          ...options.metadata
        }
      }

      adfDb.setConfig(config)

      // Denormalized meta keys for fast lookup
      adfDb.setMeta('adf_name', options.name, 'readonly')
      adfDb.setMeta('adf_handle', options.handle || slugify(options.name), 'readonly')
      adfDb.setMeta('adf_parent_did', '', 'readonly')
      adfDb.setMeta('adf_created_at', now, 'readonly')
      adfDb.setMeta('adf_updated_at', now, 'readonly')

      // Default agent key
      adfDb.setMeta('status', '', 'none')

      // Seed files: the template's content when it has any, else the code defaults.
      const seedReadme = options.template?.files?.readme
      const seedMind = options.template?.files?.mind
      const seedSoul = options.template?.files?.soul
      const documentContent = seedReadme && seedReadme.trim() ? seedReadme : getDefaultDocumentContent(options.name)
      const mindContent = seedMind && seedMind.trim() ? seedMind : DEFAULT_MIND_CONTENT
      const soulContent = seedSoul && seedSoul.trim() ? seedSoul : DEFAULT_SOUL_CONTENT
      adfDb.writeFile('README.md', Buffer.from(documentContent), 'text/markdown', 'no_delete')
      adfDb.writeFile('mind.md', Buffer.from(mindContent), 'text/markdown', 'no_delete')
      adfDb.writeFile('mind/log.md', Buffer.from(DEFAULT_MIND_LOG_CONTENT), 'text/markdown', 'no_delete')
      adfDb.writeFile('soul.md', Buffer.from(soulContent), 'text/markdown', 'no_delete')

      // Template extra files: blobs live under options.templateFilesDir (host-
      // provided; the settings JSON holds only metadata). A missing blob or a
      // path the validator rejects is skipped with a warning, never fatal.
      const extras = options.template?.files?.extra ?? []
      if (extras.length > 0 && options.templateFilesDir) {
        const written: string[] = []
        for (const extra of extras) {
          if (!/^[0-9a-f]+$/i.test(extra.id ?? '')) continue
          const invalid = validateTemplateFilePath(extra.path ?? '', written)
          if (invalid) {
            console.warn(`[AdfDatabase] Template file ${extra.id} skipped (${extra.path}): ${invalid}`)
            continue
          }
          const blobPath = join(options.templateFilesDir, extra.id)
          if (!existsSync(blobPath)) {
            console.warn(`[AdfDatabase] Template file ${extra.id} (${extra.path}) missing on disk; skipped`)
            continue
          }
          try {
            adfDb.writeFile(extra.path.trim(), readFileSync(blobPath), extra.mime || 'application/octet-stream')
            written.push(extra.path.trim())
          } catch (err) {
            console.warn(`[AdfDatabase] Template file ${extra.id} (${extra.path}) could not be copied:`, err)
          }
        }
      }

      // Identity keys are not generated by default for local ADFs.
      // Users can manually generate keys via the Identity Panel UI or IPC calls.
      // The adf_identity table schema is still created, just left empty.

      return adfDb
    } catch (error) {
      try {
        if (adfDb) adfDb.close()
        else db.close()
      } catch { /* preserve the original creation error */ }
      throw error
    }
  }

  /**
   * peekReadonly for callers outside this class. The templates folder listing
   * reads config/meta/counts out of every `.adf` it finds on each refresh, and
   * must not open (or migrate) them or litter sidecars beside them.
   */
  static peek<T>(filePath: string, fn: (db: Database.Database) => T): T {
    return AdfDatabase.peekReadonly(filePath, fn)
  }

  /** Throws for a file that no open accepts because of its schema or config, before something is done to it. */
  static assertUsable(filePath: string): void {
    AdfDatabase.peekReadonly(filePath, (db) => {
      const row = db.prepare('SELECT config_json FROM adf_config WHERE id = 1').get() as { config_json: string } | undefined
      if (row) readAgentConfig(row.config_json)
    })
  }

  /**
   * Run `fn` against a short-lived READONLY connection, then reap any WAL
   * sidecars the open itself created. Empirical (better-sqlite3 12.x): a
   * readonly connection to a WAL-mode database CREATES -wal/-shm when they
   * are absent and cannot remove them at close (readonly cannot checkpoint),
   * so an unmitigated peek would litter sidecars on every scanned file and
   * break the "only open databases have sidecars" invariant. Sidecars that
   * already existed before the peek are either live (another connection) or
   * crash leftovers owned by the sweeps — left untouched here. Errors from
   * `fn` (and the open) propagate to the caller's existing catch, as does the
   * refusal of a file that no open would accept (AdfSchemaAlteredError).
   */
  private static peekReadonly<T>(filePath: string, fn: (db: Database.Database) => T, busyTimeoutMs?: number): T {
    const hadSidecars = existsSync(`${filePath}-wal`) || existsSync(`${filePath}-shm`)
    let db: Database.Database | null = null
    try {
      db = new Database(filePath, { readonly: true })
      if (busyTimeoutMs !== undefined) db.pragma(`busy_timeout = ${Math.max(0, Math.floor(busyTimeoutMs))}`)
      checkAdfSchema(db, basename(filePath))
      return fn(db)
    } finally {
      try { db?.close() } catch { /* ignore */ }
      if (!hadSidecars) {
        // Only this peek could have created them; reapSidecars' exclusivity
        // probe makes this a no-op if someone opened the file meanwhile.
        try { AdfDatabase.reapSidecars(filePath) } catch { /* best-effort */ }
      }
    }
  }

  /**
   * Copy the .adf at `filePath`, which may be open and written meanwhile, to
   * `destPath` (which must not exist) off this thread: see copyAgentFile.
   * The copy's schema is enforced, as openAdfForWrite would; a file it refuses
   * is not copied. `cleanUp` removes the copy on failure, and when the process
   * exits meanwhile.
   */
  static async copyTo(filePath: string, destPath: string, cleanUp: () => void): Promise<void> {
    try {
      await copyAgentFile(filePath, AdfDatabase.canonicalKey(filePath), destPath, CLEAN_CLOSE_META_KEY, cleanUp)
    } finally {
      // The copy's read-only connection leaves the sidecars it made, and those
      // of a source closed meanwhile. A no-op while anything has the file open.
      try { AdfDatabase.reapSidecars(filePath) } catch { /* best-effort */ }
    }
  }

  /**
   * Remove an agent's IDENTITY from an .adf file in place, via a short-lived
   * plain connection (no migrations, no indexer, no timers — this runs on
   * files that may predate the current schema, so every table is probed).
   *
   * Deleted:
   *   - adf_identity `crypto:signing:private_key`, `crypto:signing:public_key`,
   *     `crypto:envelope:identity` — the agent's signing keypair and the
   *     envelope that seals it. On a file with no envelope recipients and no
   *     password these rows are stored PLAIN (AdfWorkspace.generateIdentityKeys),
   *     so a byte copy would hand the private key to whoever receives it.
   *   - every adf_attestations row — owner/runtime attestations name the
   *     sender's DIDs and only prove things about the sender's install.
   *   - adf_meta `adf_did`, `adf_owner_did`, `adf_runtime_did`,
   *     `adf_did_history`. `adf_parent_did` is KEPT: lineage, not identity.
   *
   * The result is an "unclaimed" agent: the review flow mints a fresh DID
   * under the receiving owner. Used for both directions of transfer — the
   * copy this install sends out, and a registry file it brings home.
   */
  static stripIdentity(filePath: string): void {
    const db = openAdfForWrite(filePath)
    try {
      db.pragma('secure_delete = ON')
      AdfDatabase.stripIdentityRows(db)
      try { db.pragma('wal_checkpoint(TRUNCATE)') } catch { /* best-effort */ }
    } finally {
      try { db.close() } catch { /* ignore */ }
    }
    try { AdfDatabase.reapSidecars(filePath) } catch { /* best-effort */ }
  }

  /** Identity deletions against an already-open connection. See stripIdentity(). */
  private static stripIdentityRows(db: Database.Database): void {
    const hasTable = (name: string): boolean =>
      !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
    if (hasTable('adf_identity')) {
      db.prepare(
        "DELETE FROM adf_identity WHERE purpose IN ('crypto:signing:private_key', 'crypto:signing:public_key', 'crypto:envelope:identity')"
      ).run()
    }
    if (hasTable('adf_attestations')) db.prepare('DELETE FROM adf_attestations').run()
    // DID history lives in adf_meta today; older/newer layouts may add a table.
    if (hasTable('adf_did_history')) db.prepare('DELETE FROM adf_did_history').run()
    if (hasTable('adf_meta')) {
      db.prepare(
        "DELETE FROM adf_meta WHERE key IN ('adf_did', 'adf_owner_did', 'adf_runtime_did', 'adf_did_history')"
      ).run()
    }
  }

  /**
   * Snapshot `filePath` to `destPath` as a copy fit to SEND to someone else:
   * "send an agent, not its identity".
   *
   * On top of stripIdentity()'s deletions (signing keys, identity envelope,
   * attestations, DID meta), the remaining adf_identity rows — the credentials
   * envelope plus everything it protects (`provider:*:apiKey`, `mcp:*`,
   * `credential_files`, KDF params) — survive ONLY when the credentials
   * envelope carries a password slot. That slot exists exactly when the owner
   * set a share password, which is the one route by which a receiver can open
   * those secrets. Without it every remaining row is deleted: owner-sealed
   * rows are unusable to a receiver (and cleared on claim anyway), and plain
   * rows must never leave this machine. With the slot, a credential stored
   * plain (written while the envelope was locked) is left out as well: the
   * password does not protect it. The owner and runtime slots stay, so the
   * owner's own copy opens on their machines without the password.
   *
   * `contents` 'agent' also leaves out the agent's history (stripHistory);
   * 'full' keeps it.
   *
   * With `signLineage` the copy also records the agent it was made from
   * (share-lineage.ts): a DID of its own, `adf_parent_did` and a `clone` cert
   * the source signs. Without it, or when the source cannot sign, the copy
   * names no parent at all. Returns whether lineage was signed.
   *
   * `omit` names tables to leave out as well (share-tables.ts).
   *
   * The copy is another agent, so it gets its own config.id: a review accepted
   * for the source's id never covers a file somebody else can edit. Nothing
   * else in the copy refers to the old id.
   *
   * The rows are removed from a working copy, and `destPath` (which must not
   * exist) is written from the rows that are left, so it holds live rows only.
   * VACUUM INTO, not VACUUM: the latter renumbers the rowids of a table
   * without an index, which breaks a local FTS or vector table that points at
   * them. The working copy is kept in a private temp folder and never beside
   * `destPath`, which may be synced.
   *
   * This thread only reads the working copy: it signs, and records what to
   * change. A worker makes the changes and writes `destPath`
   * (agent-copy.ts).
   *
   * The copy is one file in rollback-journal mode. adf_clean_close says
   * it passed an integrity check (copyAgentFile); without that marker the
   * receiver runs one on open.
   */
  static async snapshotForSend(filePath: string, destPath: string, contents: ShareContents, signLineage?: SignShareLineage, omit: string[] = []): Promise<{ lineage: boolean }> {
    // Named for sweepStaleSnapshots (daemon boot), which removes one left by a crash.
    const dir = mkdtempSync(join(tmpdir(), 'adf-snapshot-work-'))
    const working = join(dir, 'working.adf')
    const discard = (): void => rmSync(dir, { recursive: true, force: true })
    try {
      await AdfDatabase.copyTo(filePath, working, discard)
      let signed: boolean
      let writes: RecordedWrites
      const source = new Database(working, { readonly: true, fileMustExist: true })
      try {
        const lineage = signLineage?.(source) ?? null
        signed = lineage !== null
        const recording = recordWrites(source)
        writes = recording.writes
        const db = recording.view
        AdfDatabase.stripIdentityRows(db)
        db.prepare("UPDATE adf_config SET config_json = json_set(config_json, '$.id', ?) WHERE id = 1").run(_nanoid(12))
        // The strip keeps this one, which names the source's own parent.
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'adf_meta'").get()) {
          db.prepare("DELETE FROM adf_meta WHERE key = 'adf_parent_did'").run()
        }
        if (lineage) {
          const setMeta = db.prepare("INSERT OR REPLACE INTO adf_meta (key, value, protection) VALUES (?, ?, 'readonly')")
          setMeta.run('adf_did', lineage.copyDid)
          setMeta.run('adf_parent_did', lineage.sourceDid)
          const att = lineage.attestation
          db.prepare('INSERT INTO adf_attestations (issuer, subject, role, issued_at, scope, signature, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(att.issuer, att.subject, att.role, att.issued_at, att.scope, att.signature, JSON.stringify(att))
        }
        if (!AdfDatabase.hasSharePasswordSlot(db)) {
          db.prepare('DELETE FROM adf_identity').run()
        } else {
          // Plain `crypto:*` rows are public or wrapped material (envelopeForPurpose).
          db.prepare("DELETE FROM adf_identity WHERE COALESCE(encryption_algo, 'plain') = 'plain' AND substr(purpose, 1, 7) != 'crypto:'").run()
        }
        if (contents === 'agent') stripHistory(db)
        omitShareTables(db, omit)
      } finally {
        try { source.close() } catch { /* ignore */ }
      }
      await writeCopy(working, destPath, writes, discard)
      return { lineage: signed }
    } finally {
      try { await fsp.rm(dir, { recursive: true, force: true }) } catch { /* best-effort */ }
    }
  }

  /**
   * True when the credentials envelope descriptor carries a password slot.
   * Descriptors are stored PLAIN by design (they hold only wrapped material),
   * so a raw connection can read them without unlocking anything.
   */
  private static hasSharePasswordSlot(db: Database.Database): boolean {
    let row: { value: Buffer | string } | undefined
    try {
      row = db
        .prepare("SELECT value FROM adf_identity WHERE purpose = 'crypto:envelope:credentials'")
        .get() as { value: Buffer | string } | undefined
    } catch {
      return false
    }
    if (!row) return false
    try {
      const text = Buffer.isBuffer(row.value) ? row.value.toString('utf-8') : String(row.value)
      const parsed = JSON.parse(text) as { slots?: Array<{ type?: string }> }
      return Array.isArray(parsed.slots) && parsed.slots.some((s) => s?.type === 'password')
    } catch {
      return false
    }
  }

  /**
   * Peek at messaging config without fully opening the database.
   * Used for directory scanning to find agents by channel.
   */
  static peekMessagingConfig(
    filePath: string
  ): { id: string; name: string; receive: boolean; mode: string; autonomous: boolean; icon?: string; did?: string } | null {
    try {
      return AdfDatabase.peekReadonly(filePath, (db) => {
        const row = db.prepare('SELECT config_json FROM adf_config WHERE id = 1').get() as
          | { config_json: string }
          | undefined
        if (!row) return null

        const config = readAgentConfig(row.config_json)
        // The DID seeds the agent's orbital avatar in the sidebar.
        let did: string | undefined
        try {
          const meta = db.prepare("SELECT value FROM adf_meta WHERE key = 'adf_did'").get() as { value: unknown } | undefined
          const v = meta ? (Buffer.isBuffer(meta.value) ? meta.value.toString('utf-8') : String(meta.value)) : ''
          did = v || undefined
        } catch {
          did = undefined
        }
        return {
          did,
          id: config.id,
          name: config.name,
          receive: config.messaging?.receive ?? false,
          mode: config.messaging?.mode || 'proactive',
          autonomous: config.autonomous ?? false,
          icon: config.icon || undefined
        }
      })
    } catch {
      return null
    }
  }

  /**
   * What the boot envelope sweep decides on before opening a file, read
   * read-only: its schema version (null without an adf_meta table, 0 with no
   * version), its agent id (null without a config), and its identity rows'
   * purpose and encryption (no values). Errors propagate; `busyTimeoutMs`
   * bounds the wait for a lock (the sweep's 25 ms).
   */
  static peekSweepStatus(filePath: string, busyTimeoutMs?: number): {
    schemaVersion: number | null
    agentId: string | null
    identity: Array<{ purpose: string; encryption_algo: string }>
  } {
    return AdfDatabase.peekReadonly(filePath, (db) => {
      const schemaVersion = AdfDatabase.readSchemaVersion(db)
      const hasTable = (name: string) => !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name)
      const row = hasTable('adf_config')
        ? db.prepare('SELECT config_json FROM adf_config WHERE id = 1').get() as { config_json: string } | undefined
        : undefined
      let agentId: string | null = null
      try {
        const id = row ? readAgentConfig(row.config_json).id : undefined
        if (typeof id === 'string' && id) agentId = id
      } catch { /* unparsable config: no id */ }
      const identity = hasTable('adf_identity')
        ? db.prepare('SELECT purpose, encryption_algo FROM adf_identity').all() as Array<{ purpose: string; encryption_algo: string }>
        : []
      return { schemaVersion, agentId, identity }
    }, busyTimeoutMs)
  }

  static peekBootStatusDetailed(filePath: string): AdfBootStatusResult {
    try {
      return AdfDatabase.peekReadonly<AdfBootStatusResult>(filePath, (db) => {
        const row = db.prepare('SELECT config_json FROM adf_config WHERE id = 1').get() as
          | { config_json: string }
          | undefined
        if (!row) return { status: null, error: 'Missing adf_config row.' }

        const config = readAgentConfig(row.config_json)
        const hasEncrypted = !!db
          .prepare("SELECT 1 FROM adf_identity WHERE encryption_algo != 'plain' AND encryption_algo NOT LIKE 'env:%' LIMIT 1")
          .get()

        // Bounded for a file from elsewhere. Longer than the limit reads as broken, here and at the start.
        const file = db.prepare('SELECT substr(content,1,?) AS content FROM adf_files WHERE path=?')
          .get(NETWORK_FILE_MAX_CHARS + 1, NETWORK_FILE) as { content: Buffer } | undefined
        return {
          status: {
            autostart: config.autostart ?? false,
            agentId: config.id,
            agentName: config.name,
            hasEncryptedIdentity: hasEncrypted
          },
          networkFile: file ? file.content.toString() : null,
          providerKey: !!db.prepare("SELECT 1 FROM adf_identity WHERE purpose LIKE 'provider:%' LIMIT 1").get(),
          // Full parsed config from the same readonly open, so boot-path callers
          // (autostart scan, review gate) don't need a second AdfWorkspace.open.
          config
        }
      })
    } catch (err) {
      return {
        status: null,
        error: err instanceof Error ? err.message : String(err),
        ...(err instanceof AdfSchemaAlteredError || err instanceof AgentConfigUnreadableError ? { refused: true } : {}),
      }
    }
  }

  /**
   * Peek at a file's boot-relevant status: autostart flag, agent ID, and
   * whether its identity is password-protected.
   * Used by the boot scan to decide which agents to auto-start.
   */
  static peekBootStatus(
    filePath: string
  ): AdfBootStatus | null {
    return AdfDatabase.peekBootStatusDetailed(filePath).status
  }

  /** @deprecated Use peekBootStatus instead */
  static peekAutostart(filePath: string): { autostart: boolean; hasEncryptedIdentity: boolean } | null {
    const result = AdfDatabase.peekBootStatus(filePath)
    if (!result) return null
    return { autostart: result.autostart, hasEncryptedIdentity: result.hasEncryptedIdentity }
  }

  /**
   * Lightweight readonly peek of the agent's autonomy/access flags.
   * Used by the home dashboard to aggregate counts across tracked .adf files.
   * Returns null if the file cannot be opened or has no config row.
   */
  static peekAgentMeta(filePath: string): {
    autostart: boolean
    autonomous: boolean
    hostAccess: boolean
  } | null {
    try {
      return AdfDatabase.peekReadonly(filePath, (db) => {
        const row = db.prepare('SELECT config_json FROM adf_config WHERE id = 1').get() as
          | { config_json: string }
          | undefined
        if (!row) return null
        const config = readAgentConfig(row.config_json)
        return {
          autostart: config.autostart ?? false,
          autonomous: config.autonomous ?? false,
          hostAccess: config.compute?.host_access ?? false,
        }
      })
    } catch {
      return null
    }
  }

  /**
   * Lightweight readonly peek of the identity/display metadata the fleet map
   * needs to render an on-disk agent that has no running executor ("ghost").
   * Single readonly open; returns null if the file cannot be read.
   */
  static peekFleetMeta(filePath: string): {
    handle: string | null
    name: string | null
    icon: string | null
    model: string | null
    status: string | null
    did: string | null
    didHistory: string[]
    agentId: string | null
    parentDid: string | null
    createdAt: string | null
  } | null {
    try {
      return AdfDatabase.peekReadonly(filePath, (db) => {
        const row = db.prepare('SELECT config_json FROM adf_config WHERE id = 1').get() as
          | { config_json: string }
          | undefined
        let config: AgentConfig | null = null
        if (row) {
          try {
            config = readAgentConfig(row.config_json)
          } catch {
            config = null
          }
        }

        const metaStmt = db.prepare('SELECT value FROM adf_meta WHERE key = ?')
        const getMeta = (key: string): string | null =>
          (metaStmt.get(key) as { value: string } | undefined)?.value ?? null

        let didHistory: string[] = []
        const rawHistory = getMeta('adf_did_history')
        if (rawHistory) {
          try {
            const parsed = JSON.parse(rawHistory)
            didHistory = Array.isArray(parsed) ? parsed.filter((d) => typeof d === 'string' && d) : []
          } catch {
            didHistory = []
          }
        }

        return {
          handle: getMeta('adf_handle') || config?.handle || null,
          name: getMeta('adf_name') || config?.name || null,
          icon: config?.icon ?? null,
          model: config?.model?.model_id || null,
          status: getMeta('status'),
          did: getMeta('adf_did') || null,
          didHistory,
          agentId: config?.id ?? null,
          parentDid: getMeta('adf_parent_did') || null,
          createdAt: getMeta('adf_created_at') || config?.metadata?.created_at || null
        }
      })
    } catch {
      return null
    }
  }

  /**
   * Peek at a file's agent config to check MCP server references.
   * Returns the list of MCP server names referenced in the config.
   */
  static peekMcpServerNames(filePath: string): string[] {
    try {
      return AdfDatabase.peekReadonly(filePath, (db) => {
        const row = db.prepare('SELECT config_json FROM adf_config WHERE id = 1').get() as
          | { config_json: string }
          | undefined
        if (!row) return []

        const config = readAgentConfig(row.config_json)
        return (config.mcp?.servers ?? []).map((s) => s.name)
      })
    } catch {
      return []
    }
  }

  /**
   * Peek at a file's agent config to check adapter references.
   * Returns the list of adapter type keys referenced in the config.
   */
  static peekAdapterTypes(filePath: string): string[] {
    try {
      return AdfDatabase.peekReadonly(filePath, (db) => {
        const row = db.prepare('SELECT config_json FROM adf_config WHERE id = 1').get() as
          | { config_json: string }
          | undefined
        if (!row) return []

        const config = readAgentConfig(row.config_json)
        return Object.keys(config.adapters ?? {})
      })
    } catch {
      return []
    }
  }

  /**
   * Peek at a file's agent config to check provider references.
   * Returns the list of provider IDs referenced in the config.
   */
  static peekProviderIds(filePath: string): string[] {
    try {
      return AdfDatabase.peekReadonly(filePath, (db) => {
        const row = db.prepare('SELECT config_json FROM adf_config WHERE id = 1').get() as
          | { config_json: string }
          | undefined
        if (!row) return []

        const config = readAgentConfig(row.config_json)
        return (config.providers ?? []).map((p) => p.id)
      })
    } catch {
      return []
    }
  }

  /**
   * Peek at one provider entry of an agent's config without fully opening.
   * Settings → Providers uses it to tell a real override (own model/params)
   * from the unchanged copy Studio puts into every new agent.
   */
  static peekProviderConfig(filePath: string, providerId: string): AdfProviderConfig | null {
    try {
      return AdfDatabase.peekReadonly(filePath, (db) => {
        const row = db.prepare('SELECT config_json FROM adf_config WHERE id = 1').get() as
          | { config_json: string }
          | undefined
        if (!row) return null
        const config = readAgentConfig(row.config_json)
        return (config.providers ?? []).find((p) => p.id === providerId) ?? null
      })
    } catch {
      return null
    }
  }

  /**
   * Peek at identity purposes matching a prefix without fully opening.
   * Used to check credential status for MCP servers across ADF files.
   */
  static peekIdentityPurposes(filePath: string, prefix: string): string[] {
    try {
      return AdfDatabase.peekReadonly(filePath, (db) => {
        const rows = db.prepare(
          "SELECT purpose FROM adf_identity WHERE substr(purpose, 1, length(?)) = ?"
        ).all(prefix, prefix) as { purpose: string }[]
        return rows.map((r) => r.purpose)
      })
    } catch {
      return []
    }
  }

  // ===========================================================================
  // Database Setup
  // ===========================================================================

  private applyPragmas(): void {
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('synchronous = NORMAL')
    this.db.pragma('busy_timeout = 5000')
    this.db.pragma('foreign_keys = ON')
    // 64 MB page cache (negative = KiB, not pages) so a fleet-sized loop/file
    // table stays hot instead of re-reading pages per statement.
    this.db.pragma('cache_size = -65536')
    // Sorts and temp b-trees in RAM — the inbox/outbox/loop reads order by
    // columns that do not always have a covering index.
    this.db.pragma('temp_store = MEMORY')
    this.db.pragma('mmap_size = 268435456')
    this.db.loadExtension(vecExtensionPath())
  }

  private statement(name: keyof typeof AdfDatabase.queries): Database.Statement {
    return this.stmts[name] ??= AdfDatabase.queries[name](this.db)
  }

  // Prepare all statements once per distinct schema to catch missing tables
  // and columns at open time, including before discarding migration backups.
  // Subsequent connections with identical DDL only compile what they use.
  private static validatedSchema?: string

  private prepareStatements(): void {
    const rows = this.db.prepare(
      'SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY rowid LIMIT 257'
    ).raw().all()
    // Keep only a digest, never the contents of user-created tables or views.
    const schema = rows.length <= 256
      ? createHash('sha256').update(JSON.stringify(rows)).digest('hex')
      : undefined
    if (schema && schema === AdfDatabase.validatedSchema) return
    for (const name of Object.keys(AdfDatabase.queries) as Array<keyof typeof AdfDatabase.queries>) {
      this.statement(name)
    }
    AdfDatabase.validatedSchema = schema
  }

  private static readonly queries = {
    // Meta
    getMeta: db => db.prepare('SELECT value FROM adf_meta WHERE key = ?'),
    setMeta: db => db.prepare(
      'INSERT INTO adf_meta (key, value, protection) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ),
    deleteMeta: db => db.prepare('DELETE FROM adf_meta WHERE key = ?'),
    getAllMeta: db => db.prepare('SELECT key, value, protection FROM adf_meta ORDER BY key'),
    getMetaProtection: db => db.prepare('SELECT protection FROM adf_meta WHERE key = ?'),
    setMetaProtection: db => db.prepare('UPDATE adf_meta SET protection = ? WHERE key = ?'),

    // Config
    getConfig: db => db.prepare(
      'SELECT config_json FROM adf_config WHERE id = 1'
    ),
    setConfig: db => db.prepare(
      'INSERT INTO adf_config (id, config_json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at'
    ),

    // Loop. seq is stable identity; ord (nullable) is a position override used
    // by compaction summaries — the ordering key is COALESCE(ord, seq), seq.
    getLoopMessages: db => db.prepare(
      'SELECT role, content_json AS content, created_at, seq FROM adf_loop WHERE loop = ? ORDER BY COALESCE(ord, seq), seq'
    ),
    getLoopEntries: db => db.prepare(
      'SELECT seq, role, content_json, model, tokens, created_at, ord FROM adf_loop WHERE loop = ? ORDER BY COALESCE(ord, seq) ASC, seq ASC'
    ),
    getLoopEntriesLimited: db => db.prepare(
      'SELECT seq, role, content_json, model, tokens, created_at, ord FROM adf_loop WHERE loop = ? ORDER BY COALESCE(ord, seq) ASC, seq ASC LIMIT ? OFFSET ?'
    ),
    getLoopEntriesTail: db => db.prepare(
      'SELECT seq, role, content_json, model, tokens, created_at, ord FROM adf_loop WHERE loop = ? ORDER BY COALESCE(ord, seq) DESC, seq DESC LIMIT ?'
    ),
    // Keyset paging: callers pass a raw seq cursor, but rows are ordered by
    // COALESCE(ord, seq) — an ord'd summary has key << seq, so comparing the
    // raw seq against keys would re-serve already-displayed rows and inflate
    // counts. Resolve the cursor row's own key (with seq tiebreak) in SQL.
    // The cursor row is constrained to the same stream, so a seq belonging to
    // another loop resolves to an empty page instead of paging across streams.
    // Give the stream index a bound on the position before testing ties by seq.
    getLoopEntriesBefore: db => db.prepare(`
      SELECT l.seq, l.role, l.content_json, l.model, l.tokens, l.created_at, l.ord FROM adf_loop l, adf_loop c
      WHERE c.seq = ? AND l.loop = ? AND c.loop = l.loop
        AND COALESCE(l.ord, l.seq) <= COALESCE(c.ord, c.seq)
        AND (COALESCE(l.ord, l.seq) < COALESCE(c.ord, c.seq) OR l.seq < c.seq)
      ORDER BY COALESCE(l.ord, l.seq) DESC, l.seq DESC LIMIT ?`
    ),
    getLoopCountBefore: db => db.prepare(`
      SELECT COUNT(*) as count FROM adf_loop l, adf_loop c
      WHERE c.seq = ? AND l.loop = ? AND c.loop = l.loop
        AND COALESCE(l.ord, l.seq) <= COALESCE(c.ord, c.seq)
        AND (COALESCE(l.ord, l.seq) < COALESCE(c.ord, c.seq) OR l.seq < c.seq)`
    ),
    // Nullable explicit seq: NULL lets AUTOINCREMENT assign; an explicit seq
    // above sqlite_sequence raises it (no future collisions), below leaves it.
    appendLoopEntry: db => db.prepare(
      'INSERT INTO adf_loop (seq, role, content_json, model, tokens, created_at, ord, loop) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ),
    clearLoop: db => db.prepare('DELETE FROM adf_loop WHERE loop = ?'),
    updateLoopContent: db => db.prepare('UPDATE adf_loop SET content_json = ? WHERE seq = ? AND loop = ?'),
    deleteLoopBySeqs: db => db.prepare('DELETE FROM adf_loop WHERE loop = ? AND seq IN (SELECT value FROM json_each(?))'),
    getOldestLoopOrderKey: db => db.prepare(
      'SELECT seq, COALESCE(ord, seq) AS key FROM adf_loop WHERE loop = ? ORDER BY COALESCE(ord, seq), seq LIMIT 1'
    ),
    listLoopSeqs: db => db.prepare('SELECT seq FROM adf_loop WHERE loop = ?').pluck(),
    getLoopCount: db => db.prepare('SELECT COUNT(*) as count FROM adf_loop WHERE loop = ?'),
    getLoopUsageRows: db => db.prepare(
      'SELECT model, tokens FROM adf_loop WHERE loop = ? ORDER BY COALESCE(ord, seq), seq'
    ),
    getLastAssistantTokens: db => db.prepare(
      'SELECT tokens FROM adf_loop WHERE loop = ? AND role = \'assistant\' AND tokens IS NOT NULL ORDER BY COALESCE(ord, seq) DESC, seq DESC LIMIT 1'
    ),
    getAssistantTokenRows: db => db.prepare(
      'SELECT seq, tokens FROM adf_loop WHERE loop = ? AND role = \'assistant\' AND tokens IS NOT NULL ORDER BY COALESCE(ord, seq), seq'
    ),

    // Inbox
    getInboxMessageById: db => db.prepare('SELECT * FROM adf_inbox WHERE id = ?'),
    // Counting/grouping statements: callers that only need tallies must never
    // pull `content`/`attachments` (base64 blobs) back through JS.
    getInboxCounts: db => db.prepare(
      'SELECT status, COUNT(*) as count FROM adf_inbox GROUP BY status'
    ),
    getInboxCountByStatus: db => db.prepare(
      'SELECT COUNT(*) as count FROM adf_inbox WHERE status = ?'
    ),
    getInboxUnreadBySender: db => db.prepare(
      'SELECT "from" as sender, COUNT(*) as count FROM adf_inbox WHERE status = \'unread\' GROUP BY "from"'
    ),
    getInboxUnreadBySource: db => db.prepare(
      "SELECT COALESCE(source, 'mesh') as source, COUNT(*) as count FROM adf_inbox WHERE status = 'unread' GROUP BY COALESCE(source, 'mesh')"
    ),
    getOldestUnreadInbox: db => db.prepare(
      "SELECT MIN(received_at) as oldest FROM adf_inbox WHERE status = 'unread'"
    ),
    hasInboxMessage: db => db.prepare('SELECT 1 FROM adf_inbox WHERE source = ? AND message_id = ? LIMIT 1'),
    // `+"from"`: seek by message_id (idx_adf_inbox_message_id), never by a busy sender's rows.
    findInboxMessage: db => db.prepare('SELECT id FROM adf_inbox WHERE message_id = ? AND +"from" = ? LIMIT 1'),
    archiveAllInbox: db => db.prepare(
      "UPDATE adf_inbox SET status = 'archived' WHERE status != 'archived'"
    ),
    deleteInboxMessage: db => db.prepare('DELETE FROM adf_inbox WHERE id = ?'),
    addInboxMessage: db => db.prepare(`
      INSERT INTO adf_inbox (id, message_id, "from", "to", reply_to, network, thread_id, parent_id, subject, content, content_type, attachments, meta, sender_alias, recipient_alias, owner, card, return_path, source, source_context, sent_at, received_at, status, original_message)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    updateInboxStatus: db => db.prepare(
      'UPDATE adf_inbox SET status = ? WHERE id = ?'
    ),

    // Outbox
    getOutboxCount: db => db.prepare('SELECT COUNT(*) AS count FROM adf_outbox'),
    getOutboxCountByStatus: db => db.prepare('SELECT COUNT(*) AS count FROM adf_outbox WHERE status = ?'),
    getOutboxMessages: db => db.prepare(
      'SELECT * FROM adf_outbox ORDER BY created_at DESC'
    ),
    getOutboxByStatus: db => db.prepare(
      'SELECT * FROM adf_outbox WHERE status = ? ORDER BY created_at DESC'
    ),
    addOutboxMessage: db => db.prepare(`
      INSERT INTO adf_outbox (id, message_id, "from", "to", address, reply_to, network, thread_id, parent_id, subject, content, content_type, attachments, meta, sender_alias, recipient_alias, owner, card, return_path, status_code, created_at, delivered_at, status, original_message)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    updateOutboxStatus: db => db.prepare(
      'UPDATE adf_outbox SET status = ? WHERE id = ?'
    ),
    updateOutboxDelivery: db => db.prepare(
      'UPDATE adf_outbox SET status = ?, delivered_at = ? WHERE id = ?'
    ),
    updateOutboxDeliveryFull: db => db.prepare(
      'UPDATE adf_outbox SET status = ?, status_code = ?, delivered_at = ? WHERE id = ?'
    ),
    updateOutboxMeta: db => db.prepare(
      'UPDATE adf_outbox SET meta = ? WHERE id = ?'
    ),
    findOutboxByPlatformMessageId: db => db.prepare(`
      SELECT id FROM adf_outbox
      WHERE instr(meta, ?) > 0
        AND (json_extract(meta, '$.message_id') = ? OR EXISTS (SELECT 1 FROM json_each(meta, '$.message_ids') WHERE value = ?))
      ORDER BY created_at DESC LIMIT 1
    `),

    // Timers
    getTimers: db => db.prepare(
      'SELECT id, schedule_json, next_wake_at, payload, scope, lambda, warm, run_count, created_at, last_fired_at, locked, loop, expired FROM adf_timers ORDER BY expired ASC, next_wake_at ASC'
    ),
    addTimer: db => db.prepare(
      'INSERT INTO adf_timers (schedule_json, next_wake_at, payload, scope, lambda, warm, run_count, created_at, last_fired_at, locked, loop) VALUES (?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, ?)'
    ),
    advanceTimer: db => db.prepare(
      'UPDATE adf_timers SET next_wake_at=?, run_count=?, last_fired_at=? WHERE id=?'
    ),
    updateTimer: db => db.prepare(
      'UPDATE adf_timers SET schedule_json=?, next_wake_at=?, payload=?, scope=?, lambda=?, warm=?, locked=?, expired=0 WHERE id=?'
    ),
    deleteTimer: db => db.prepare('DELETE FROM adf_timers WHERE id = ?'),
    deleteTimers: db => db.prepare('DELETE FROM adf_timers WHERE id IN (SELECT value FROM json_each(?))'),
    expireTimer: db => db.prepare(
      'UPDATE adf_timers SET expired = 1, run_count = ?, last_fired_at = ? WHERE id = ? AND next_wake_at = ? AND run_count = ? AND expired = 0'
    ),
    advanceClaimedTimer: db => db.prepare(
      'UPDATE adf_timers SET next_wake_at = ?, run_count = ?, last_fired_at = ? WHERE id = ? AND next_wake_at = ? AND run_count = ? AND expired = 0'
    ),
    // "Due" = active timers whose wake time has passed (the fire query).
    // Rows flagged expired are history and must never refire.
    getDueTimers: db => db.prepare(
      'SELECT id, schedule_json, next_wake_at, payload, scope, lambda, warm, run_count, created_at, last_fired_at, locked, loop, expired FROM adf_timers WHERE next_wake_at >= ? AND next_wake_at <= ? AND expired = 0 ORDER BY next_wake_at ASC'
    ),
    getNextTimerWake: db => db.prepare(
      'SELECT next_wake_at FROM adf_timers WHERE expired = 0 ORDER BY next_wake_at ASC LIMIT 1'
    ).pluck(),
    getTotalChanges: db => db.prepare(
      'SELECT total_changes()'
    ).pluck(),

    // Files
    readFile: db => db.prepare(
      'SELECT content, mime_type, size, protection, authorized, created_at, updated_at FROM adf_files WHERE path = ?'
    ),
    fileContentEquals: db => db.prepare(
      'SELECT CASE WHEN length(content) = ? THEN content = ? ELSE 0 END AS same FROM adf_files WHERE path = ?'
    ),
    writeFile: db => db.prepare(`
      INSERT INTO adf_files (path, content, mime_type, size, protection, authorized, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 0, ?, ?)
    `),
    updateFile: db => db.prepare(`
      UPDATE adf_files SET content = ?, mime_type = ?, size = ?, authorized = 0, updated_at = ? WHERE path = ?
    `),
    deleteFile: db => db.prepare("DELETE FROM adf_files WHERE path = ? AND protection = 'none'"),
    listFiles: db => db.prepare(
      `SELECT ${FILE_LIST_COLUMNS} FROM adf_files`
    ),
    fileExists: db => db.prepare('SELECT 1 FROM adf_files WHERE path = ?'),
    // Canonical primary doc is README.md; fall back to legacy document.md for
    // un-migrated files (README wins if both somehow exist).
    getDocumentFile: db => db.prepare(
      "SELECT path, content FROM adf_files WHERE path = 'README.md' OR path = 'document.md' ORDER BY CASE WHEN path = 'README.md' THEN 0 ELSE 1 END LIMIT 1"
    ),
    getFileMeta: db => db.prepare(
      'SELECT path, mime_type, size, protection, authorized, created_at, updated_at FROM adf_files WHERE path = ?'
    ),
    // A move deauthorizes, as a write does: triggers and timers bind code by
    // path, so moving an authorized file onto a path a binding already names
    // would decide when it runs without the owner. The owner re-authorizes.
    renameFile: db => db.prepare(
      'UPDATE adf_files SET path = ?, authorized = 0, updated_at = ? WHERE path = ?'
    ),
    // Every path under `from/`: the range ('0' follows '/') reads the path
    // index; the substr test keeps it exact in a UTF-16 file, whose BINARY
    // order is not code point order.
    renameFolder: db => db.prepare(`
      UPDATE adf_files SET path = @to || substr(path, length(@from) + 1), authorized = 0, updated_at = @now
      WHERE path >= @from || '/' AND path < @from || '0' AND substr(path, 1, length(@from) + 1) = @from || '/'
    `),
    setFileProtection: db => db.prepare(
      'UPDATE adf_files SET protection = ?, updated_at = ? WHERE path = ?'
    ),
    getFileProtection: db => db.prepare(
      'SELECT protection FROM adf_files WHERE path = ?'
    ),
    getFileAuthorized: db => db.prepare(
      'SELECT authorized FROM adf_files WHERE path = ?'
    ),
    setFileAuthorized: db => db.prepare(
      'UPDATE adf_files SET authorized = ?, updated_at = ? WHERE path = ?'
    ),

    // Identity
    getIdentity: db => db.prepare(
      'SELECT value, encryption_algo, salt FROM adf_identity WHERE purpose = ?'
    ),
    // code_access is only set on INSERT — an upsert on an existing row keeps
    // whatever flag the row already has (so a user's revoke sticks).
    setIdentity: db => db.prepare(
      'INSERT INTO adf_identity (purpose, value, encryption_algo, code_access) VALUES (?, ?, ?, ?) ON CONFLICT(purpose) DO UPDATE SET value = excluded.value, encryption_algo = excluded.encryption_algo'
    ),
    deleteIdentity: db => db.prepare(
      'DELETE FROM adf_identity WHERE purpose = ?'
    ),
    listIdentityByPrefix: db => db.prepare(
      "SELECT purpose FROM adf_identity WHERE substr(purpose, 1, length(?)) = ?"
    ),
    getIdentityFull: db => db.prepare(
      'SELECT purpose, value, encryption_algo, salt, kdf_params, code_access FROM adf_identity WHERE purpose = ?'
    ),
    getAllIdentityFull: db => db.prepare(
      'SELECT purpose, value, encryption_algo, salt, kdf_params, code_access FROM adf_identity'
    ),
    // Password-locked means password-KDF-encrypted rows. Envelope-sealed rows
    // (env:*) unlock automatically via owner/runtime keys and must NOT trip
    // the password prompt.
    hasEncryptedIdentity: db => db.prepare(
      "SELECT 1 FROM adf_identity WHERE encryption_algo != 'plain' AND encryption_algo NOT LIKE 'env:%' LIMIT 1"
    ),
    setIdentityRaw: db => db.prepare(
      'INSERT INTO adf_identity (purpose, value, encryption_algo, salt, kdf_params, code_access) VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT(purpose) DO UPDATE SET value = excluded.value, encryption_algo = excluded.encryption_algo, salt = excluded.salt, kdf_params = excluded.kdf_params'
    ),
    listAllIdentityPurposes: db => db.prepare('SELECT purpose FROM adf_identity'),
    getIdentityRow: db => db.prepare(
      'SELECT purpose, encryption_algo, code_access FROM adf_identity WHERE purpose = ?'
    ),
    setIdentityCodeAccess: db => db.prepare(
      'UPDATE adf_identity SET code_access = ? WHERE purpose = ?'
    ),

    // Audit
    insertAudit: db => db.prepare(
      'INSERT INTO adf_audit (source, start_seq, end_seq, ref, entry_count, size_bytes, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ),
    getAuditById: db => db.prepare(
      'SELECT id, source, start_seq, end_seq, ref, entry_count, size_bytes, data, created_at FROM adf_audit WHERE id = ?'
    ),
    listAudits: db => db.prepare(
      'SELECT id, source, start_seq, end_seq, ref, entry_count, size_bytes, created_at FROM adf_audit ORDER BY created_at DESC, id DESC'
    ),

    // Loop slice operations (range boundaries are ordering-key values, not raw
    // seqs — an ord'd summary row must resolve at its display position)
    getLoopSeqs: db => db.prepare(
      'SELECT seq, COALESCE(ord, seq) AS ord_key FROM adf_loop WHERE loop = ? ORDER BY COALESCE(ord, seq) ASC, seq ASC'
    ),
    hasLoopSeq: db => db.prepare(
      'SELECT 1 FROM adf_loop WHERE loop = ? AND seq = ? LIMIT 1'
    ),
    getLoopEntriesBySeqRange: db => db.prepare(
      'SELECT seq, role, content_json, model, tokens, created_at, ord FROM adf_loop WHERE loop = ? AND COALESCE(ord, seq) >= ? AND COALESCE(ord, seq) <= ? ORDER BY COALESCE(ord, seq) ASC, seq ASC'
    ),
    deleteLoopBySeqRange: db => db.prepare(
      'DELETE FROM adf_loop WHERE loop = ? AND COALESCE(ord, seq) >= ? AND COALESCE(ord, seq) <= ?'
    ),

    // Tasks
    insertTask: db => db.prepare(
      'INSERT INTO adf_tasks (id, tool, args, status, created_at, origin, requires_authorization, executor_managed, approval_meta, loop) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ),
    getTask: db => db.prepare(
      'SELECT id, tool, args, status, result, error, created_at, completed_at, origin, requires_authorization, executor_managed, approval_meta FROM adf_tasks WHERE id = ?'
    ),
    updateTaskStatus: db => db.prepare(
      // Cancelled is final: a run that settles after a cancel must not revive the row.
      "UPDATE adf_tasks SET status = ?, result = ?, error = ?, completed_at = ? WHERE id = ? AND status != 'cancelled'"
    ),
    setTaskRequiresAuthorization: db => db.prepare(
      'UPDATE adf_tasks SET requires_authorization = 1 WHERE id = ?'
    ),
    setTaskExecutorManaged: db => db.prepare(
      'UPDATE adf_tasks SET executor_managed = 1 WHERE id = ?'
    ),
    setTaskApprovalMeta: db => db.prepare(
      'UPDATE adf_tasks SET approval_meta = ? WHERE id = ?'
    ),
    updateTaskArgs: db => db.prepare(
      'UPDATE adf_tasks SET args = ? WHERE id = ?'
    ),
    getTasksByStatus: db => db.prepare(
      'SELECT id, tool, args, status, result, error, created_at, completed_at, origin, requires_authorization, executor_managed, approval_meta FROM adf_tasks WHERE status = ? ORDER BY created_at ASC LIMIT ?'
    ),
    getAllTasks: db => db.prepare(
      'SELECT id, tool, args, status, result, error, created_at, completed_at, origin, requires_authorization, executor_managed, approval_meta FROM adf_tasks ORDER BY created_at DESC LIMIT ?'
    ),

    // Logs
    insertLog: db => db.prepare(
      'INSERT INTO adf_logs (level, origin, event, target, message, data, created_at, loop) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ),
    getLogs: db => db.prepare(
      'SELECT id, level, origin, event, target, message, data, created_at FROM adf_logs ORDER BY id DESC LIMIT ?'
    ),
    getLogsAfterId: db => db.prepare(
      'SELECT id, level, origin, event, target, message, data, created_at FROM adf_logs WHERE id > ? ORDER BY id ASC LIMIT ?'
    ),
    clearLogs: db => db.prepare('DELETE FROM adf_logs'),
    // Ring-buffer trim by id arithmetic. adf_logs.id is AUTOINCREMENT and rows
    // only ever leave from the front (this trim) or all at once (clearLogs), so
    // the live id range stays contiguous and `max - maxRows` is the exact cut
    // point — no COUNT(*), no OFFSET scan. On an empty table MAX(id) is NULL,
    // the comparison is NULL, and nothing is deleted.
    trimLogs: db => db.prepare(
      'DELETE FROM adf_logs WHERE id <= (SELECT MAX(id) FROM adf_logs) - ?'
    ),
    countLogs: db => db.prepare('SELECT COUNT(*) as count FROM adf_logs'),
  } satisfies Record<string, (db: Database.Database) => Database.Statement>

  // ===========================================================================
  // Meta Table
  // ===========================================================================

  getMeta(key: string): string | null {
    const row = this.statement('getMeta').get(key) as { value: string } | undefined
    return row?.value ?? null
  }

  setMeta(key: string, value: string, protection: MetaProtectionLevel = 'none'): void {
    this.statement('setMeta').run(key, value, protection)
  }

  /**
   * Atomically add `delta` to a numeric meta value; creates the key at `delta`
   * when missing. Returns the new value, or null when the stored value isn't a
   * number.
   *
   * Read-modify-write done by the caller CANNOT be safe: concurrent async tasks
   * each read the same base, add their own delta, and the second write lands
   * lower than the first — which on an `increment`-protected key surfaces as a
   * bogus "must increase" denial (and a human approval prompt) for what is
   * really a lost update. An IMMEDIATE transaction takes the write lock before
   * the read, so the whole operation is atomic against other processes too, and
   * synchronous better-sqlite3 makes it atomic against other JS in-process.
   */
  incrementMeta(key: string, delta: number, protection: MetaProtectionLevel = 'none'): string | null {
    // The wrapper is built once and reused — db.transaction() compiles three
    // statements (BEGIN/COMMIT/ROLLBACK variants) on every call otherwise.
    this.incrementMetaTxn ??= this.db.transaction(
      (k: string, d: number, prot: MetaProtectionLevel): string | null => {
        const row = this.statement('getMeta').get(k) as { value: string } | undefined
        if (row === undefined) {
          const initial = formatMetaNumber(d)
          this.statement('setMeta').run(k, initial, prot)
          return initial
        }
        // Number('') and Number(' ') are 0 — an empty value is not a counter.
        const current = row.value.trim() === '' ? NaN : Number(row.value)
        if (!Number.isFinite(current)) return null
        const next = formatMetaNumber(current + d)
        this.statement('setMeta').run(k, next, prot)
        return next
      }
    )
    return this.incrementMetaTxn.immediate(key, delta, protection) as string | null
  }

  deleteMeta(key: string): boolean {
    const result = this.statement('deleteMeta').run(key)
    return result.changes > 0
  }

  getAllMeta(): Array<{ key: string; value: string; protection: MetaProtectionLevel }> {
    return this.statement('getAllMeta').all() as Array<{ key: string; value: string; protection: MetaProtectionLevel }>
  }

  getMetaProtection(key: string): MetaProtectionLevel | null {
    const row = this.statement('getMetaProtection').get(key) as { protection: MetaProtectionLevel } | undefined
    return row?.protection ?? null
  }

  setMetaProtection(key: string, protection: MetaProtectionLevel): boolean {
    const result = this.statement('setMetaProtection').run(protection, key)
    return result.changes > 0
  }

  // ===========================================================================
  // Identity / Keystore
  // ===========================================================================

  getIdentity(purpose: string): string | null {
    const row = this.statement('getIdentity').get(purpose) as
      | { value: Buffer | Uint8Array; encryption_algo: string; salt: Buffer | Uint8Array | null }
      | undefined
    if (!row) return null
    // Only return plain values directly; encrypted values need decryption via getIdentityDecrypted
    if (row.encryption_algo !== 'plain') return null
    const buf = Buffer.isBuffer(row.value) ? row.value : Buffer.from(row.value)
    return buf.toString('utf-8')
  }

  setIdentity(purpose: string, value: string, codeAccess = false): void {
    this.statement('setIdentity').run(purpose, Buffer.from(value, 'utf-8'), 'plain', codeAccess ? 1 : 0)
  }

  deleteIdentity(purpose: string): boolean {
    if (!this.getIdentityRow(purpose)) return false
    return this.scrubbed(() => this.statement('deleteIdentity').run(purpose).changes > 0)
  }

  /**
   * Prefix matches are exact and case-sensitive (substr, not LIKE): with LIKE,
   * `_` and `%` in a server or adapter name were wildcards and ASCII case was
   * ignored, so detaching one server deleted another's credentials.
   */
  deleteIdentityByPrefix(prefix: string): number {
    if (this.listIdentityPurposes(prefix).length === 0) return 0
    const stmt = this.db.prepare("DELETE FROM adf_identity WHERE substr(purpose, 1, length(?)) = ?")
    return this.scrubbed(() => stmt.run(prefix, prefix).changes)
  }

  listIdentityPurposes(prefix?: string): string[] {
    if (prefix) {
      const rows = this.statement('listIdentityByPrefix').all(prefix, prefix) as { purpose: string }[]
      return rows.map((r) => r.purpose)
    }
    const rows = this.statement('listAllIdentityPurposes').all() as { purpose: string }[]
    return rows.map((r) => r.purpose)
  }

  /**
   * Run identity writes that remove or replace a secret, in one transaction,
   * so that the old value does not stay in the file: `secure_delete` zeroes
   * what the writes free, and the WAL is emptied after the commit. An older
   * copy of a row in space that was already free is not reached; only a
   * VACUUM removes that.
   */
  scrubbed<T>(fn: () => T): T {
    const before = this.db.pragma('secure_delete', { simple: true }) as number
    if (before !== 1) this.db.pragma('secure_delete = ON')
    try {
      return this.immediateTransaction(() => {
        this.walScrubPending = true
        return fn()
      })
    } finally {
      if (before !== 1) this.db.pragma(`secure_delete = ${before === 2 ? 'FAST' : 'OFF'}`)
    }
  }

  /** Set by scrubbed(): the WAL still holds the old values, and is emptied once no transaction is open. */
  private walScrubPending = false

  /** Best-effort and short: a WAL another connection is reading is emptied when the file closes. */
  private scrubWal(): void {
    if (!this.walScrubPending || this.db.inTransaction) return
    // A copy being made keeps the WAL from being emptied: a later transaction does it, or close().
    if (copyInFlight(AdfDatabase.canonicalKey(this.filePath))) return
    this.walScrubPending = false
    const before = this.db.pragma('busy_timeout', { simple: true }) as number
    try {
      this.db.pragma('busy_timeout = 100')
      this.checkpoint()
    } catch { /* emptied at close */ } finally {
      this.db.pragma(`busy_timeout = ${before}`)
    }
  }

  // --- Encrypted identity methods ---

  /**
   * Ensure a value from better-sqlite3 BLOB (Uint8Array) is a real Buffer.
   */
  private toBuffer(val: Buffer | Uint8Array | null): Buffer | null {
    if (val === null || val === undefined) return null
    return Buffer.isBuffer(val) ? val : Buffer.from(val)
  }

  private normalizeIdentityRow(row: IdentityRow): IdentityRow {
    return {
      ...row,
      value: this.toBuffer(row.value)!,
      salt: this.toBuffer(row.salt)
    }
  }

  getIdentityRaw(purpose: string): IdentityRow | null {
    const row = this.statement('getIdentityFull').get(purpose) as IdentityRow | undefined
    if (!row) return null
    return this.normalizeIdentityRow(row)
  }

  setIdentityRaw(
    purpose: string,
    value: Buffer,
    encryption_algo: string,
    salt: Buffer | null,
    kdf_params: string | null
  ): void {
    const write = () => { this.statement('setIdentityRaw').run(purpose, value, encryption_algo, salt ?? null, kdf_params ?? null) }
    // Encrypting a row that was stored plain: its plaintext must not stay behind.
    if (encryption_algo !== 'plain' && this.getIdentityRow(purpose)?.encryption_algo === 'plain') this.scrubbed(write)
    else write()
  }

  getIdentityDecrypted(purpose: string, derivedKey: Buffer | null): string | null {
    const row = this.getIdentityRaw(purpose)
    if (!row) return null
    if (row.encryption_algo === 'plain') {
      return row.value.toString('utf-8')
    }
    if (!derivedKey || !row.salt) return null
    try {
      const plaintext = decrypt(row.value, derivedKey, row.salt)
      return plaintext.toString('utf-8')
    } catch {
      return null
    }
  }

  isPasswordProtected(): boolean {
    return !!this.statement('hasEncryptedIdentity').get()
  }

  getAllIdentityRaw(): IdentityRow[] {
    const rows = this.statement('getAllIdentityFull').all() as IdentityRow[]
    return rows.map((r) => this.normalizeIdentityRow(r))
  }

  listIdentityEntries(): Array<{ purpose: string; encrypted: boolean; code_access: boolean }> {
    const rows = this.statement('getAllIdentityFull').all() as IdentityRow[]
    return rows.map((r) => ({
      purpose: r.purpose,
      encrypted: r.encryption_algo !== 'plain',
      code_access: !!(r as unknown as { code_access?: number }).code_access
    }))
  }

  /**
   * Get identity row metadata (without decrypting).
   * Used by get_identity to check code_access flag before returning the value.
   */
  getIdentityRow(purpose: string): { purpose: string; code_access: boolean; encryption_algo: string } | null {
    const row = this.statement('getIdentityRow').get(purpose) as
      { purpose: string; encryption_algo: string; code_access: number } | undefined
    if (!row) return null
    return { purpose: row.purpose, code_access: !!row.code_access, encryption_algo: row.encryption_algo }
  }

  /**
   * Update the code_access flag for an identity row.
   */
  setIdentityCodeAccess(purpose: string, codeAccess: boolean): boolean {
    const result = this.statement('setIdentityCodeAccess').run(codeAccess ? 1 : 0, purpose)
    return result.changes > 0
  }

  // ===========================================================================
  // Attestations (ADF_IDENTITY_SPEC D15)
  // ===========================================================================

  /** All attestations, oldest first, parsed from the signed canonical JSON. */
  listAttestations(): Array<Record<string, unknown>> {
    const rows = this.db
      .prepare('SELECT raw_json FROM adf_attestations ORDER BY id ASC')
      .all() as { raw_json: string }[]
    const out: Array<Record<string, unknown>> = []
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.raw_json)
        if (parsed && typeof parsed === 'object') out.push(parsed)
      } catch { /* skip unparseable row */ }
    }
    return out
  }

  insertAttestation(att: {
    issuer: string
    subject: string
    role: string
    issued_at: string
    expires_at?: string
    scope?: string
    signature: string
  }): void {
    this.db
      .prepare(
        'INSERT INTO adf_attestations (issuer, subject, role, issued_at, expires_at, scope, signature, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(att.issuer, att.subject, att.role, att.issued_at, att.expires_at ?? null, att.scope ?? null, att.signature, JSON.stringify(att))
  }

  /**
   * Delete attestations with the given roles (current-state certs being
   * replaced on re-key). Append-only roles (clone, rotation, …) are never
   * passed here.
   */
  deleteAttestationsByRoles(roles: string[]): number {
    if (roles.length === 0) return 0
    const placeholders = roles.map(() => '?').join(', ')
    const result = this.db
      .prepare(`DELETE FROM adf_attestations WHERE role IN (${placeholders})`)
      .run(...roles)
    return result.changes
  }

  deleteAllAttestations(): void {
    this.db.prepare('DELETE FROM adf_attestations').run()
  }

  /**
   * Re-sign rows in place: each row whose signature is `from` takes `to`
   * (same issuer, subject and role), keeping its id and place. A row changed
   * or removed meanwhile matches nothing and is left as it is. Returns the
   * rows updated.
   */
  resignAttestations(updates: Array<{ from: string; to: Parameters<AdfDatabase['insertAttestation']>[0] }>): number {
    const stmt = this.db.prepare('UPDATE adf_attestations SET signature = ?, raw_json = ? WHERE signature = ?')
    let changed = 0
    for (const { from, to } of updates) changed += stmt.run(to.signature, JSON.stringify(to), from).changes
    return changed
  }

  deleteAllIdentity(): void {
    this.scrubbed(() => { this.db.prepare('DELETE FROM adf_identity').run() })
  }

  // ===========================================================================
  // Agent Config
  // ===========================================================================

  /** The config as the file holds it, with what getConfig leaves out. */
  private storedConfig(): AgentConfig {
    const row = this.statement('getConfig').get() as { config_json: string } | undefined
    if (!row) {
      throw new Error('Agent config not found')
    }
    return parseAgentConfig(row.config_json)
  }

  /** What the file holds and getConfig leaves out of its compute settings, for the review. */
  getUnusableSwitches(): ReturnType<typeof unusableSwitches> {
    return unusableSwitches(this.storedConfig())
  }

  getConfig(): AgentConfig {
    const config = this.storedConfig()

    // Backfill handle from adf_meta so the stored handle is always the source of truth.
    // config.handle is optional in the JSON — without this, the mesh re-derives from
    // the file path on every registration, which is unstable across renames/moves.
    if (!config.handle) {
      const storedHandle = this.getMeta('adf_handle')
      if (storedHandle) config.handle = storedHandle
    }

    // Drop retired built-ins and carry renamed ones over (keeping the owner's
    // flags) before the backfill below, so a rename isn't shadowed by a fresh
    // default. Loops' allow-lists get the same treatment.
    let added = false
    const declared = new Set(config.tools.map(t => t.name))
    const tools = config.tools.flatMap((t) => {
      if (RETIRED_TOOL_NAMES.has(t.name)) return []
      const renamed = TOOL_NAME_RENAMES[t.name]
      if (!renamed) return [t]
      if (declared.has(renamed)) return []
      declared.add(renamed)
      return [{ ...t, name: renamed }]
    })
    if (tools.length !== config.tools.length || tools.some((t, i) => t !== config.tools[i])) {
      config.tools = tools
      added = true
    }
    for (const loop of config.loops ?? []) {
      if (!Array.isArray(loop.tools)) continue
      const kept = [...new Set(loop.tools
        .filter((name) => !RETIRED_TOOL_NAMES.has(name))
        .map((name) => TOOL_NAME_RENAMES[name] ?? name))]
      if (kept.length !== loop.tools.length || kept.some((name, i) => name !== loop.tools![i])) {
        loop.tools = kept
        added = true
      }
    }

    // Backfill tool visibility for pre-visible local files and any tools from
    // DEFAULT_TOOLS missing from this agent's config. New tools are added with
    // their default enabled/restricted/visible state so they
    // appear in the UI immediately for existing agents.
    const existing = new Set(config.tools.map(t => t.name))
    for (const tool of config.tools) {
      if (tool.visible === undefined) {
        tool.visible = tool.enabled
        added = true
      }
    }
    for (const dt of defaultTools) {
      if (!existing.has(dt.name)) {
        config.tools.push({ ...dt })
        added = true
      }
    }
    // ONE-TIME grandfather of the inter-loop tools into pre-existing loops.
    //
    // `loop_send`/`loop_list` used to be "essentials": unioned into every
    // derived loop config regardless of `loop.tools`. They are ordinary
    // allow-list entries now, so every loop written under the old rule would
    // silently go mute on the first open after the change. Append them where
    // they are missing, matching the grant those loops actually had.
    //
    // Gated on a meta flag, not on the names' absence — that difference is the
    // whole point. An absence test would resurrect the names every read, so an
    // owner who deliberately un-ticks `loop_send` to make a mute loop could
    // never make one. With the flag, this runs exactly once per file: the
    // marker is written on the first read regardless of whether anything
    // changed (a loop-less agent has nothing to grandfather and is marked
    // done), and every read after it is a no-op.
    if (!this.getMeta(LOOP_TOOLS_BACKFILL_META)) {
      for (const loop of config.loops ?? []) {
        // `tools` absent is the old "essentials only" reflective loop — it held
        // both names too, so it is grandfathered like the rest.
        const tools = Array.isArray(loop.tools) ? loop.tools : (loop.tools = [])
        for (const name of LEGACY_ESSENTIAL_LOOP_TOOLS) {
          if (tools.includes(name)) continue
          tools.push(name)
          added = true
        }
      }
      this.setMeta(LOOP_TOOLS_BACKFILL_META, '1')
    }

    // NOTE: legacy config-format rewrites (thinking_budget fold, key removals)
    // belong in the versioned migration pipeline in open(), not here. Only the
    // dynamic merges above (handle, retired tool names, tool visibility, new
    // default tools, the loop grandfather) may patch on read — they depend on app state, not file
    // format version.

    if (added) {
      this.writeConfig(config)
    }

    return withoutUnusable(config)
  }

  /**
   * setConfig calls through this connection: with dataVersion(), a cheap "did
   * the config change" check for callers that cache it (RuntimeService's
   * running-agent config).
   */
  private configWrites = 0
  private dataVersionStmt: Database.Statement | null = null

  configWriteCount(): number {
    return this.configWrites
  }

  /**
   * SQLite's `PRAGMA data_version`: changes when another connection (another
   * process, or another handle in this one) commits to the file; this
   * connection's own writes leave it unchanged (configWriteCount counts those).
   */
  dataVersion(): number {
    this.dataVersionStmt ??= this.db.prepare('PRAGMA data_version').pluck()
    return this.dataVersionStmt.get() as number
  }

  /**
   * Changes whenever the file may have: another connection commits
   * (data_version) or this one writes, generic SQL included (total_changes).
   * null inside a transaction: a rollback undoes its writes but not the
   * stamp. Take it before the read it stamps, so a commit racing that read
   * only invalidates it.
   */
  changeStamp(): string | null {
    if (this.db.inTransaction) return null
    return `${this.dataVersion()}:${this.statement('getTotalChanges').get()}`
  }

  /** `config` itself loses what no reader can use, so a caller that keeps it has what the file has. */
  setConfig(config: AgentConfig): void {
    checkAgentConfig(config)
    this.writeConfig(withoutUnusable(config))
  }

  private writeConfig(config: AgentConfig): void {
    const now = new Date().toISOString()
    config.metadata.updated_at = now
    this.statement('setConfig').run(JSON.stringify(config), now)
    this.configWrites++

    // Keep denormalized meta keys in sync
    this.setMeta('adf_name', config.name)
    if (typeof config.handle === 'string' && config.handle) this.setMeta('adf_handle', config.handle)
    this.setMeta('adf_updated_at', now)
  }

  // ===========================================================================
  // Loop Table
  // ===========================================================================

  // Every adf_loop statement takes `loop` REQUIRED and undefaulted: AdfWorkspace
  // is the only caller and always knows its binding, so a default would only
  // ever serve to silently leak one stream's rows into another's.
  getLoopEntries(loop: string, limit?: number, offset?: number): LoopEntryRow[] {
    let rows: Array<{ seq: number; role: string; content_json: string; model: string | null; tokens: string | null; created_at: number; ord: number | null }>

    if (limit !== undefined) {
      rows = this.statement('getLoopEntriesLimited').all(loop, limit, offset ?? 0) as typeof rows
    } else {
      rows = this.statement('getLoopEntries').all(loop) as typeof rows
    }

    return rows.map((row) => this.rowToLoopEntry(row))
  }

  /** Session restore needs the entire stream, but no model or usage metadata. */
  getLoopMessages(loop: string): LLMMessage[] {
    const stmt = this.statement('getLoopMessages')
    const messages = stmt.all(loop) as LLMMessage[]
    for (const message of messages) message.content = JSON.parse(message.content as string)
    return messages
  }

  /** Read the newest rows by display order using the loop index in reverse. */
  getLoopEntriesTail(loop: string, limit: number): LoopEntryRow[] {
    const rows = this.statement('getLoopEntriesTail').all(loop, limit) as Parameters<AdfDatabase['rowToLoopEntry']>[0][]
    return rows.reverse().map((row) => this.rowToLoopEntry(row))
  }

  /**
   * Parse an `adf_loop.tokens` cell. Only a JSON object is a usage record —
   * legacy rows stored a bare integer, and `JSON.parse('123')` is a perfectly
   * valid parse that yields a number, so a try/catch alone let those rows
   * through as a truthy non-object (every field undefined → every sum 0).
   */
  private static parseLoopTokens(raw: string | null | undefined): LoopTokenUsage | undefined {
    if (!raw) return undefined
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as LoopTokenUsage
      return undefined
    } catch {
      return undefined
    }
  }

  private rowToLoopEntry(row: { seq: number; role: string; content_json: string; model: string | null; tokens: string | null; created_at: number; ord: number | null }): LoopEntryRow {
    return {
      seq: row.seq,
      role: row.role as 'user' | 'assistant',
      content_json: JSON.parse(row.content_json) as ContentBlock[],
      model: row.model ?? undefined,
      tokens: AdfDatabase.parseLoopTokens(row.tokens),
      created_at: row.created_at,
      ord: row.ord ?? undefined
    }
  }

  /** Keyset pagination: the `limit` entries immediately preceding `beforeSeq`
   *  in the ordering key, in ascending order. Stable while the agent appends,
   *  unlike OFFSET. */
  getLoopEntriesBefore(loop: string, beforeSeq: number, limit: number): LoopEntryRow[] {
    const rows = this.statement('getLoopEntriesBefore').all(beforeSeq, loop, limit) as Array<{
      seq: number; role: string; content_json: string; model: string | null; tokens: string | null; created_at: number; ord: number | null
    }>
    rows.reverse()
    return rows.map((row) => this.rowToLoopEntry(row))
  }

  getLoopCountBefore(loop: string, beforeSeq: number): number {
    const row = this.statement('getLoopCountBefore').get(beforeSeq, loop) as { count: number }
    return row.count
  }

  appendLoopEntry(
    loop: string,
    role: 'user' | 'assistant',
    content: ContentBlock[],
    model?: string,
    tokens?: LoopTokenUsage,
    createdAt?: number,
    opts?: { seq?: number; ord?: number }
  ): number {
    const result = this.statement('appendLoopEntry').run(
      opts?.seq ?? null,
      role,
      JSON.stringify(content),
      model ?? null,
      tokens ? JSON.stringify(tokens) : null,
      createdAt ?? Date.now(),
      opts?.ord ?? null,
      loop
    )
    this.bumpLoopRevision(loop)
    if (content.some(block => block.type === 'file_ref')) this.getFileRefRegistry().noteContent(content)
    return Number(result.lastInsertRowid)
  }

  /** File-reference state of this file, shared by every connection to it (see file-ref-registry.ts). */
  getFileRefRegistry(): FileRefRegistry {
    return fileRefRegistry(this, this.filePath === ':memory:' ? null : AdfDatabase.canonicalKey(this.filePath))
  }

  /**
   * Rows of every loop that hold a `file_ref` block (a prefilter: the caller
   * parses and checks). One scan of adf_loop; callers run it only when a
   * referenced file is renamed or deleted.
   */
  getLoopRowsWithFileRefs(): Array<{ seq: number; loop: string; content_json: string }> {
    return this.db.prepare(
      `SELECT seq, loop, content_json FROM adf_loop WHERE instr(content_json, '"file_ref"') > 0`
    ).all() as Array<{ seq: number; loop: string; content_json: string }>
  }

  /** Replace one row's content in place (file references rewritten on rename/delete). */
  updateLoopContent(loop: string, seq: number, content: ContentBlock[]): void {
    this.statement('updateLoopContent').run(JSON.stringify(content), seq, loop)
    this.bumpLoopRevision(loop)
  }

  /** Wipe ONE stream. The whole-table wipe is clearAllLoops(). */
  clearLoop(loop: string): void {
    this.statement('clearLoop').run(loop)
    this.bumpLoopRevision(loop)
  }

  /**
   * Wipe EVERY loop stream. Cross-loop by construction, so it bumps the global
   * epoch — without that, a side loop's in-flight compaction would see its own
   * counter unchanged and commit its summary into the emptied table.
   */
  clearAllLoops(): void {
    this.db.prepare('DELETE FROM adf_loop').run()
    this.bumpAllLoopRevisions()
  }

  getLoopCount(loop: string): number {
    const row = this.statement('getLoopCount').get(loop) as { count: number }
    return row.count
  }

  /** Usage for every role in display order, including compaction summaries. */
  getLoopUsageRows(loop: string): Array<Pick<LoopEntryRow, 'model' | 'tokens'>> {
    const rows = this.statement('getLoopUsageRows').all(loop) as Array<{ model: string | null; tokens: string | null }>
    return rows.map(row => ({ model: row.model ?? undefined, tokens: AdfDatabase.parseLoopTokens(row.tokens) }))
  }

  /**
   * Usage record of the newest assistant row that carries one — the billing
   * figures of the call that produced that row. NOT a context-size baseline:
   * after a voluntary compaction the preserved row still (honestly) reports
   * the pre-compaction input. Readers wanting "how full is the window" use the
   * `context_baseline_tokens` meta key and fall back here only for files that
   * predate it.
   */
  getLastAssistantTokens(loop: string): LoopTokenUsage | undefined {
    const row = this.statement('getLastAssistantTokens').get(loop) as { tokens: string } | undefined
    return AdfDatabase.parseLoopTokens(row?.tokens)
  }

  /**
   * Every assistant row's usage record, in loop order (oldest first).
   * Unchanged reads reuse one immutable snapshot. Local stream revisions and
   * SQLite data_version cover our writes and commits from other connections.
   * Never reuse or retain a transaction's snapshot: it may later roll back.
   */
  getAssistantTokenRows(loop: string): AssistantTokenRows {
    const inTransaction = this.db.inTransaction
    const dataVersion = this.dataVersion()
    const revision = this.getLoopRevision(loop)
    const epoch = this.getLoopEpoch()
    const cached = this.assistantTokenCache
    if (!inTransaction && cached?.loop === loop && cached.revision === revision &&
        cached.epoch === epoch && cached.dataVersion === dataVersion) return cached.rows
    // Release stale/other-loop snapshots even if the replacement is too large.
    this.assistantTokenCache = null
    const rows = this.statement('getAssistantTokenRows').all(loop) as Array<{ seq: number; tokens: string }>
    const out: Array<Readonly<{ seq: number; tokens: Readonly<LoopTokenUsage> }>> = []
    let chars = 0
    for (const row of rows) {
      chars += row.tokens.length
      const tokens = AdfDatabase.parseLoopTokens(row.tokens)
      if (tokens) out.push(Object.freeze({ seq: row.seq, tokens: Object.freeze(tokens) }))
    }
    const result = Object.freeze(out)
    if (!inTransaction && rows.length <= MAX_CACHED_USAGE_ROWS && chars <= MAX_CACHED_USAGE_CHARS) {
      // Stamp BEFORE the query: a concurrent external commit is either seen
      // by this query or invalidates the snapshot at the next read.
      this.assistantTokenCache = { loop, revision, epoch, dataVersion, rows: result }
    }
    return result
  }

  /** Loop rows in display order: each row's seq plus its ordering key
   *  (COALESCE(ord, seq)). Positional operations resolve boundaries against
   *  ordKey, never raw seq — an ord'd summary sorts at its override position. */
  getLoopSeqs(loop: string): Array<{ seq: number; ordKey: number }> {
    const rows = this.statement('getLoopSeqs').all(loop) as Array<{ seq: number; ord_key: number }>
    return rows.map(r => ({ seq: r.seq, ordKey: r.ord_key }))
  }

  /** True when the row with this seq still exists in the loop (a compaction or
   *  clear that archived it makes this false). Indexed point lookup. */
  hasLoopSeq(loop: string, seq: number): boolean {
    return this.statement('hasLoopSeq').get(loop, seq) !== undefined
  }

  /** Entries whose ordering key falls in [minKey, maxKey], in display order. */
  getLoopEntriesBySeqRange(loop: string, minKey: number, maxKey: number): LoopEntryRow[] {
    const rows = this.statement('getLoopEntriesBySeqRange').all(loop, minKey, maxKey) as Array<{
      seq: number; role: string; content_json: string; model: string | null; tokens: string | null; created_at: number; ord: number | null
    }>
    return rows.map((row) => this.rowToLoopEntry(row))
  }

  /** Delete entries whose ordering key falls in [minKey, maxKey]. */
  deleteLoopBySeqRange(loop: string, minKey: number, maxKey: number): number {
    const result = this.statement('deleteLoopBySeqRange').run(loop, minKey, maxKey)
    this.bumpLoopRevision(loop)
    return result.changes
  }

  /** Delete exactly the given seqs (compaction archive path). seq is globally
   *  unique, but the loop filter stays so a stale seq list can never reach
   *  another stream. */
  deleteLoopBySeqs(loop: string, seqs: number[]): number {
    if (seqs.length === 0) return 0
    const changes = this.statement('deleteLoopBySeqs').run(loop, JSON.stringify(seqs)).changes
    this.bumpLoopRevision(loop)
    return changes
  }

  // ===========================================================================
  // Audit
  // ===========================================================================

  insertAudit(
    source: string,
    info: { startSeq?: number | null; endSeq?: number | null; ref?: string | null; entryCount: number; sizeBytes: number; data: Buffer }
  ): number {
    const result = this.statement('insertAudit').run(
      source,
      info.startSeq ?? null,
      info.endSeq ?? null,
      info.ref ?? null,
      info.entryCount,
      info.sizeBytes,
      info.data,
      Date.now()
    )
    return Number(result.lastInsertRowid)
  }

  getAuditById(id: number): {
    id: number; source: string; start_seq: number | null; end_seq: number | null; ref: string | null
    entry_count: number; size_bytes: number; data: Buffer; created_at: number
  } | null {
    const row = this.statement('getAuditById').get(id) as {
      id: number; source: string; start_seq: number | null; end_seq: number | null; ref: string | null
      entry_count: number; size_bytes: number; data: Buffer; created_at: number
    } | undefined
    return row ?? null
  }

  listAudits(): Array<{
    id: number; source: string; start_seq: number | null; end_seq: number | null; ref: string | null
    entry_count: number; size_bytes: number; created_at: number
  }> {
    return this.statement('listAudits').all() as Array<{
      id: number; source: string; start_seq: number | null; end_seq: number | null; ref: string | null
      entry_count: number; size_bytes: number; created_at: number
    }>
  }

  private loopAuditStmts = new Map<number, { list: Database.Statement }>()

  /**
   * Metadata of every seq-addressable loop-audit row among `sources`, newest
   * archived rows first (end_seq DESC). Read-only scroll-back over compacted
   * and cleared history; the blobs are fetched one at a time by id.
   */
  listLoopAuditMeta(sources: string[]): Array<{ id: number; start_seq: number; end_seq: number; size_bytes: number }> {
    if (sources.length === 0) return []
    let stmts = this.loopAuditStmts.get(sources.length)
    if (!stmts) {
      const placeholders = sources.map(() => '?').join(', ')
      stmts = {
        list: this.db.prepare(
          `SELECT id, start_seq, end_seq, size_bytes FROM adf_audit
           WHERE source IN (${placeholders}) AND start_seq IS NOT NULL AND end_seq IS NOT NULL
           ORDER BY end_seq DESC, id DESC`
        )
      }
      this.loopAuditStmts.set(sources.length, stmts)
    }
    return stmts.list.all(...sources) as Array<{ id: number; start_seq: number; end_seq: number; size_bytes: number }>
  }

  getOldestLoopOrderKey(loop: string): { seq: number; key: number } | undefined {
    return this.statement('getOldestLoopOrderKey').get(loop) as { seq: number; key: number } | undefined
  }

  listLoopSeqs(loop: string): number[] {
    return this.statement('listLoopSeqs').all(loop) as number[]
  }

  // ===========================================================================
  // Filter-based Inbox/Outbox queries (for msg_delete audit)
  // ===========================================================================

  getInboxByFilter(filter: { status?: string; from?: string; source?: string; before?: number; thread_id?: string }): InboxMessage[] {
    const conditions: string[] = []
    const params: unknown[] = []
    if (filter.status) { conditions.push('status = ?'); params.push(filter.status) }
    if (filter.from) { conditions.push('"from" = ?'); params.push(filter.from) }
    if (filter.source) { conditions.push('source = ?'); params.push(filter.source) }
    if (filter.before) { conditions.push('received_at < ?'); params.push(filter.before) }
    if (filter.thread_id) { conditions.push('thread_id = ?'); params.push(filter.thread_id) }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const rows = this.db.prepare(`SELECT * FROM adf_inbox ${where} ORDER BY received_at DESC`).all(...params) as Array<Record<string, unknown>>
    return rows.map(r => this.rowToInboxMessage(r))
  }

  deleteInboxByFilter(filter: { status?: string; from?: string; source?: string; before?: number; thread_id?: string }): number {
    const conditions: string[] = []
    const params: unknown[] = []
    if (filter.status) { conditions.push('status = ?'); params.push(filter.status) }
    if (filter.from) { conditions.push('"from" = ?'); params.push(filter.from) }
    if (filter.source) { conditions.push('source = ?'); params.push(filter.source) }
    if (filter.before) { conditions.push('received_at < ?'); params.push(filter.before) }
    if (filter.thread_id) { conditions.push('thread_id = ?'); params.push(filter.thread_id) }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const result = this.db.prepare(`DELETE FROM adf_inbox ${where}`).run(...params)
    return result.changes
  }

  getOutboxByFilter(filter: { status?: string; to?: string; before?: number; thread_id?: string }): OutboxMessage[] {
    const conditions: string[] = []
    const params: unknown[] = []
    if (filter.status) { conditions.push('status = ?'); params.push(filter.status) }
    if (filter.to) { conditions.push('"to" = ?'); params.push(filter.to) }
    if (filter.before) { conditions.push('created_at < ?'); params.push(filter.before) }
    if (filter.thread_id) { conditions.push('thread_id = ?'); params.push(filter.thread_id) }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const rows = this.db.prepare(`SELECT * FROM adf_outbox ${where} ORDER BY created_at DESC`).all(...params) as Array<Record<string, unknown>>
    return rows.map(r => this.rowToOutboxMessage(r))
  }

  deleteOutboxByFilter(filter: { status?: string; to?: string; before?: number; thread_id?: string }): number {
    const conditions: string[] = []
    const params: unknown[] = []
    if (filter.status) { conditions.push('status = ?'); params.push(filter.status) }
    if (filter.to) { conditions.push('"to" = ?'); params.push(filter.to) }
    if (filter.before) { conditions.push('created_at < ?'); params.push(filter.before) }
    if (filter.thread_id) { conditions.push('thread_id = ?'); params.push(filter.thread_id) }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const result = this.db.prepare(`DELETE FROM adf_outbox ${where}`).run(...params)
    return result.changes
  }

  // ===========================================================================
  // Transaction wrapper
  // ===========================================================================

  private txnFn: Database.Transaction<(body: () => unknown) => unknown> | null = null

  /** One better-sqlite3 transaction function that runs its argument, reused by every call. */
  private get txn(): Database.Transaction<(body: () => unknown) => unknown> {
    return (this.txnFn ??= this.db.transaction((body: () => unknown) => body()))
  }

  /** Whether SQLite finds the file whole. Opening skips this check for a file whose last close was clean. */
  isIntact(): boolean {
    return this.db.pragma('integrity_check(1)', { simple: true }) === 'ok'
  }

  /** Feed `hash` with everything the file holds (hashContent). */
  hashContent(hash: Hash): void {
    this.transaction(() => hashContent(this.db, hash))
  }

  transaction<T>(fn: () => T): T {
    try {
      return this.txn(fn) as T
    } finally {
      this.scrubWal()
    }
  }

  /**
   * `fn` in a BEGIN IMMEDIATE transaction: the file's write lock is taken
   * before `fn` reads, so a check-then-write in it is atomic against every
   * other connection (another process provisioning the same file). Inside a
   * transaction already, a savepoint. `busyTimeoutMs`: how long BEGIN waits
   * for another connection's write lock before SQLITE_BUSY (the connection's
   * own busy_timeout, 5 s, otherwise).
   */
  immediateTransaction<T>(fn: () => T, busyTimeoutMs?: number): T {
    try {
      return this.runImmediate(fn, busyTimeoutMs)
    } finally {
      this.scrubWal()
    }
  }

  private runImmediate<T>(fn: () => T, busyTimeoutMs?: number): T {
    if (busyTimeoutMs === undefined || this.db.inTransaction) return this.txn.immediate(fn) as T
    const before = this.db.pragma('busy_timeout', { simple: true }) as number
    this.db.pragma(`busy_timeout = ${Math.max(0, Math.floor(busyTimeoutMs))}`)
    try {
      return this.txn.immediate(fn) as T
    } finally {
      this.db.pragma(`busy_timeout = ${before}`)
    }
  }

  // ===========================================================================
  // Inbox
  // ===========================================================================

  /**
   * The newest `limit` messages of one status (all statuses when omitted),
   * newest first, equal timestamps in insertion order. `original_message`,
   * the raw platform payload, only when asked for.
   */
  readInboxMessages(status: InboxStatus | undefined, limit: number | undefined, includeOriginal: boolean): InboxMessage[] {
    // msg_read's limit semantics, as Array.slice coerces them: zero is
    // unlimited, a positive fraction rounds down, and a negative limit drops
    // that many rows from the end.
    const end = limit ? Math.trunc(limit) : Infinity
    const limited = end >= 0 && Number.isSafeInteger(end)
    const rows = this.mailboxRows('inbox', status, { limit: limited ? end : undefined }, includeOriginal ? '*' : INBOX_READ_COLUMNS)
    return (end < 0 ? rows.slice(0, end) : rows).map(row => this.rowToInboxMessage(row))
  }

  /** Page row IDs before reading bodies. The rowid tie-breaker keeps equal
   * timestamps stable across pages, including batches with a single timestamp. */
  private mailboxRows(
    box: 'inbox' | 'outbox', status: InboxStatus | OutboxStatus | undefined,
    { limit, offset = 0, search }: MailboxQuery, columns: string,
    messageId?: string,
  ): Array<Record<string, unknown>> {
    const sent = box === 'outbox'
    const table = sent ? 'adf_outbox' : 'adf_inbox'
    const order = sent ? 'created_at DESC, rowid DESC' : 'received_at DESC, rowid'
    const filters: string[] = []
    const params: unknown[] = []
    if (status) {
      filters.push('status = ?')
      params.push(status)
    }
    if (messageId !== undefined) {
      filters.push('id = ?')
      params.push(messageId)
    }
    const term = search?.trim().toLowerCase()
    if (term) {
      // SQLite lower() only folds ASCII. Keep the panel's Unicode substring
      // matching and treat % and _ literally, even beyond the preview.
      if (!this.registeredMailSearch) {
        // One SQLite-to-JS call per candidate, even for a no-match search.
        this.db.function('adf_mail_matches', { deterministic: true, directOnly: true },
          (address, alias, subject, content, needle) => Number([address, alias, subject, content].some(
            value => typeof value === 'string' && value.toLowerCase().includes(needle as string)
          )))
        this.registeredMailSearch = true
      }
      const party = sent ? '"to", recipient_alias' : '"from", sender_alias'
      filters.push(`adf_mail_matches(${party}, subject, content, ?)`)
      params.push(term)
    }
    const where = filters.length ? 'WHERE ' + filters.join(' AND ') : ''
    let rowFilter = where
    if (limit !== undefined || offset) {
      rowFilter = `WHERE rowid IN (SELECT rowid FROM ${table} ${where} ORDER BY ${order} LIMIT ? OFFSET ?)`
      params.push(limit ?? -1, offset)
    }
    const sql = `SELECT ${columns} FROM ${table} ${rowFilter} ORDER BY ${order}`
    let stmt = this.mailboxStmts.get(sql)
    if (!stmt) {
      stmt = this.db.prepare(sql)
      this.mailboxStmts.set(sql, stmt)
    }
    return stmt.all(...params) as Array<Record<string, unknown>>
  }

  readInboxPage(status: InboxStatus | undefined, query: MailboxQuery, includeOriginal: boolean): InboxMessage[] {
    // Only the signature badge needs metadata. The JSON arrow preserves booleans.
    const columns = query.preview
      ? `id, "from", sender_alias, substr(subject, 1, 240) AS subject, substr(content, 1, 240) AS content,
         source, received_at, status, CASE WHEN meta IS NOT NULL THEN json_object(
           'message_verified', meta -> 'message_verified', 'payload_verified', meta -> 'payload_verified'
         ) END AS meta`
      : includeOriginal ? '*' : INBOX_READ_COLUMNS
    return this.mailboxRows('inbox', status, query, columns).map(row => this.rowToInboxMessage(row))
  }

  readOutboxPage(status: OutboxStatus | undefined, query: OutboxQuery): OutboxMessage[] {
    if (!query.limit && !query.offset && !query.search && query.messageId === undefined && !query.preview) {
      return this.getOutboxMessages(status)
    }
    const columns = query.preview
      ? `id, "from", "to", recipient_alias, substr(subject, 1, 240) AS subject,
         substr(content, 1, 240) AS content, created_at, status, status_code`
      : '*'
    return this.mailboxRows('outbox', status, query, columns, query.messageId).map(row => this.rowToOutboxMessage(row))
  }

  getOutboxCount(status?: OutboxStatus): number {
    const row = status ? this.statement('getOutboxCountByStatus').get(status) : this.statement('getOutboxCount').get()
    return (row as { count: number }).count
  }

  getInboxMessageById(id: string): InboxMessage | null {
    const row = this.statement('getInboxMessageById').get(id) as Record<string, unknown> | undefined
    return row ? this.rowToInboxMessage(row) : null
  }

  /**
   * Per-status row counts, resolved in SQL. The alternative — counting the
   * arrays readInboxMessages() returns — drags every body and every base64
   * attachment through JSON.parse just to read `.length`.
   */
  getInboxCounts(): { unread: number; read: number; archived: number; total: number } {
    const counts = { unread: 0, read: 0, archived: 0, total: 0 }
    const rows = this.statement('getInboxCounts').all() as Array<{ status: string; count: number }>
    for (const row of rows) {
      if (row.status === 'unread' || row.status === 'read' || row.status === 'archived') {
        counts[row.status] = row.count
      }
      counts.total += row.count
    }
    return counts
  }

  getInboxCount(status: InboxStatus): number {
    return (this.statement('getInboxCountByStatus').get(status) as { count: number }).count
  }

  /** Unread tallies grouped by sender and by source, plus the oldest arrival. */
  getUnreadInboxSummary(): {
    bySender: Record<string, number>
    bySource: Record<string, number>
    oldest: number | undefined
  } {
    const bySender: Record<string, number> = {}
    for (const row of this.statement('getInboxUnreadBySender').all() as Array<{ sender: string; count: number }>) {
      bySender[row.sender] = row.count
    }
    const bySource: Record<string, number> = {}
    for (const row of this.statement('getInboxUnreadBySource').all() as Array<{ source: string; count: number }>) {
      bySource[row.source] = row.count
    }
    const oldest = (this.statement('getOldestUnreadInbox').get() as { oldest: number | null }).oldest
    return { bySender, bySource, oldest: oldest ?? undefined }
  }

  /** True when an inbox row from this source already carries this platform message_id (dedup guard for redelivery/backfill overlap). */
  hasInboxMessage(source: string, messageId: string): boolean {
    return this.statement('hasInboxMessage').get(source, messageId) !== undefined
  }

  /** The inbox row holding this sender's message with this ALF id, or null. */
  findInboxMessage(from: string, messageId: string): string | null {
    return (this.statement('findInboxMessage').get(messageId, from) as { id: string } | undefined)?.id ?? null
  }

  addInboxMessage(msg: Omit<InboxMessage, 'id'>): string {
    const id = nanoid()
    const args = [
      id,
      msg.message_id ?? null,
      msg.from,
      msg.to ?? null,
      msg.reply_to ?? null,
      msg.network ?? 'devnet',
      msg.thread_id ?? null,
      msg.parent_id ?? null,
      msg.subject ?? null,
      msg.content,
      msg.content_type ?? null,
      msg.attachments ? JSON.stringify(msg.attachments) : null,
      msg.meta ? JSON.stringify(msg.meta) : null,
      msg.sender_alias ?? null,
      msg.recipient_alias ?? null,
      msg.owner ?? null,
      msg.card ?? null,
      msg.return_path ?? null,
      msg.source ?? 'mesh',
      msg.source_context ? JSON.stringify(msg.source_context) : null,
      msg.sent_at ?? null,
      msg.received_at,
      msg.status,
      msg.original_message ?? null
    ]
    // As one array: a list given as an argument of its own fills several columns, and the fields come from the sender.
    this.statement('addInboxMessage').run(args)
    return id
  }

  /** One transaction for the whole batch. */
  updateInboxStatus(ids: readonly string[], status: InboxStatus): void {
    const stmt = this.statement('updateInboxStatus')
    this.db.transaction(() => {
      for (const id of ids) stmt.run(status, id)
    })()
  }

  archiveAllInbox(): number {
    const result = this.statement('archiveAllInbox').run()
    return result.changes
  }

  deleteInboxMessage(id: string): boolean {
    const result = this.statement('deleteInboxMessage').run(id)
    return result.changes > 0
  }

  getUnreadInboxCount(): number {
    return this.getInboxCount('unread')
  }

  private rowToInboxMessage(row: Record<string, unknown>): InboxMessage {
    return {
      id: row.id as string,
      from: row.from as string,
      to: row.to as string | undefined,
      reply_to: row.reply_to as string | undefined,
      network: row.network as string | undefined,
      thread_id: row.thread_id as string | undefined,
      parent_id: row.parent_id as string | undefined,
      subject: row.subject as string | undefined,
      content: row.content as string,
      content_type: row.content_type as string | undefined,
      attachments: row.attachments
        ? (JSON.parse(row.attachments as string) as StoredAttachment[])
        : undefined,
      meta: row.meta ? (JSON.parse(row.meta as string) as Record<string, unknown>) : undefined,
      sender_alias: row.sender_alias as string | undefined,
      recipient_alias: row.recipient_alias as string | undefined,
      message_id: row.message_id as string | undefined,
      owner: row.owner as string | undefined,
      card: row.card as string | undefined,
      return_path: row.return_path as string | undefined,
      source: (row.source as string) ?? 'mesh',
      source_context: row.source_context ? (JSON.parse(row.source_context as string) as Record<string, unknown>) : undefined,
      sent_at: row.sent_at as number | undefined,
      received_at: row.received_at as number,
      status: row.status as InboxStatus,
      original_message: row.original_message as string | undefined
    }
  }

  // ===========================================================================
  // Outbox
  // ===========================================================================

  getOutboxMessages(status?: OutboxStatus): OutboxMessage[] {
    let rows: Array<Record<string, unknown>>

    if (status) {
      rows = this.statement('getOutboxByStatus').all(status) as typeof rows
    } else {
      rows = this.statement('getOutboxMessages').all() as typeof rows
    }

    return rows.map((row) => this.rowToOutboxMessage(row))
  }

  addOutboxMessage(msg: Omit<OutboxMessage, 'id'>): string {
    const id = nanoid()
    // As one array, as in addInboxMessage.
    this.statement('addOutboxMessage').run([
      id,
      msg.message_id ?? null,
      msg.from,
      msg.to,
      msg.address ?? '',
      msg.reply_to ?? null,
      msg.network ?? 'devnet',
      msg.thread_id ?? null,
      msg.parent_id ?? null,
      msg.subject ?? null,
      msg.content,
      msg.content_type ?? null,
      msg.attachments ? JSON.stringify(msg.attachments) : null,
      msg.meta ? JSON.stringify(msg.meta) : null,
      msg.sender_alias ?? null,
      msg.recipient_alias ?? null,
      msg.owner ?? null,
      msg.card ?? null,
      msg.return_path ?? null,
      msg.status_code ?? null,
      msg.created_at,
      msg.delivered_at ?? null,
      msg.status,
      msg.original_message ?? null
    ])
    return id
  }

  updateOutboxStatus(id: string, status: OutboxStatus, deliveredAt?: number): void {
    if (deliveredAt !== undefined) {
      this.statement('updateOutboxDelivery').run(status, deliveredAt, id)
    } else {
      this.statement('updateOutboxStatus').run(status, id)
    }
  }

  updateOutboxDeliveryFull(id: string, status: OutboxStatus, statusCode: number | null, deliveredAt: number | null): void {
    this.statement('updateOutboxDeliveryFull').run(status, statusCode, deliveredAt, id)
  }

  updateOutboxMeta(id: string, meta: Record<string, unknown>): void {
    this.statement('updateOutboxMeta').run(JSON.stringify(meta), id)
  }

  /**
   * The newest outbox row whose delivery meta names this platform message:
   * as `message_id`, or in `message_ids` (a delivery of several messages).
   */
  findOutboxByPlatformMessageId(messageId: string | number): string | null {
    // instr() on the id skips parsing the meta of rows that cannot match. Only
    // for ids every JSON writer spells as is; others match on '' (every row).
    const needle = typeof messageId === 'number' || (/^[\x20-\x7e]*$/.test(messageId) && !/["\\/]/.test(messageId))
      ? String(messageId)
      : ''
    const row = this.statement('findOutboxByPlatformMessageId').get(needle, messageId, messageId) as { id: string } | undefined
    return row?.id ?? null
  }

  private rowToOutboxMessage(row: Record<string, unknown>): OutboxMessage {
    return {
      id: row.id as string,
      from: row.from as string,
      to: row.to as string,
      address: (row.address as string) ?? '',
      reply_to: row.reply_to as string | undefined,
      network: row.network as string | undefined,
      thread_id: row.thread_id as string | undefined,
      parent_id: row.parent_id as string | undefined,
      subject: row.subject as string | undefined,
      content: row.content as string,
      content_type: row.content_type as string | undefined,
      attachments: row.attachments
        ? (JSON.parse(row.attachments as string) as StoredAttachment[])
        : undefined,
      meta: row.meta ? (JSON.parse(row.meta as string) as Record<string, unknown>) : undefined,
      sender_alias: row.sender_alias as string | undefined,
      recipient_alias: row.recipient_alias as string | undefined,
      message_id: row.message_id as string | undefined,
      owner: row.owner as string | undefined,
      card: row.card as string | undefined,
      return_path: row.return_path as string | undefined,
      status_code: row.status_code as number | undefined,
      created_at: row.created_at as number,
      delivered_at: row.delivered_at as number | undefined,
      status: row.status as OutboxStatus,
      original_message: row.original_message as string | undefined
    }
  }

  // ===========================================================================
  // Timers
  // ===========================================================================

  private rowToTimer(row: {
    id: number
    schedule_json: string
    next_wake_at: number
    payload: string | null
    scope: string
    lambda: string | null
    warm: number
    run_count: number
    created_at: number
    last_fired_at: number | null
    locked: number
    loop?: string | null
    expired?: number
  }): Timer {
    // Parse scope: JSON array like '["system"]' or legacy single value like 'agent'
    let scope: Timer['scope']
    try {
      const parsed = JSON.parse(row.scope)
      scope = Array.isArray(parsed) ? parsed : [parsed]
    } catch {
      scope = [row.scope as 'system' | 'agent']
    }
    return {
      id: row.id,
      schedule: JSON.parse(row.schedule_json) as TimerSchedule,
      next_wake_at: row.next_wake_at,
      payload: row.payload ?? undefined,
      scope,
      lambda: row.lambda ?? undefined,
      warm: row.warm === 1 ? true : undefined,
      run_count: row.run_count,
      created_at: row.created_at,
      last_fired_at: row.last_fired_at ?? undefined,
      locked: !!row.locked || undefined,
      // NULL means main — the column is only ever non-null for a side loop, so
      // consumers read `timer.loop ?? MAIN_LOOP`.
      loop: row.loop ?? undefined,
      expired: !!row.expired || undefined
    }
  }

  getTimers(): Timer[] {
    const rows = this.statement('getTimers').all() as Array<Parameters<AdfDatabase['rowToTimer']>[0]>
    return rows.map((row) => this.rowToTimer(row))
  }

  /** `loop` is the stream the wake dispatches to; NULL (absent) means main. */
  addTimer(schedule: TimerSchedule, nextWakeAt: number, payload?: string, scope: string[] = ['system'], lambda?: string, warm?: boolean, locked?: boolean, loop?: string): number {
    const now = Date.now()
    const result = this.statement('addTimer').run(
      JSON.stringify(schedule), nextWakeAt, payload ?? null, JSON.stringify(scope), lambda ?? null, warm ? 1 : 0, now, locked ? 1 : 0, loop ?? null
    )
    return Number(result.lastInsertRowid)
  }

  /**
   * Advance a recurring timer in place after it fires. In-place UPDATE (not
   * delete+INSERT) so concurrent runtimes on the same file are idempotent —
   * re-inserting renewals doubled the row count per fire cycle.
   */
  advanceTimer(id: number, nextWakeAt: number, runCount: number, lastFiredAt: number): boolean {
    const result = this.statement('advanceTimer').run(nextWakeAt, runCount, lastFiredAt, id)
    return result.changes > 0
  }

  updateTimer(id: number, schedule: TimerSchedule, nextWakeAt: number, payload?: string, scope: string[] = ['system'], lambda?: string, warm?: boolean, locked?: boolean): boolean {
    const result = this.statement('updateTimer').run(
      JSON.stringify(schedule), nextWakeAt, payload ?? null, JSON.stringify(scope), lambda ?? null, warm ? 1 : 0, locked ? 1 : 0, id
    )
    return result.changes > 0
  }

  /** Re-point a timer at another loop (null = main). */
  setTimerLoop(id: number, loop: string | null): boolean {
    return this.db.prepare('UPDATE adf_timers SET loop = ? WHERE id = ?').run(loop, id).changes > 0
  }

  deleteTimer(id: number): boolean {
    const result = this.statement('deleteTimer').run(id)
    return result.changes > 0
  }

  deleteTimers(ids: number[]): number {
    if (ids.length === 0) return 0
    return this.statement('deleteTimers').run(JSON.stringify(ids)).changes
  }

  /**
   * Settle one due occurrence: expire the row (`nextWakeAt` null) or advance
   * it, count the run and stamp the fire. Conditional on the row still being
   * on that occurrence (same wake time and run count, not expired), so of two
   * runtimes polling one file exactly one claim succeeds.
   */
  claimTimer(id: number, expectedNextWakeAt: number, expectedRunCount: number, nextWakeAt: number | null, firedAt: number): boolean {
    const result = nextWakeAt === null
      ? this.statement('expireTimer').run(expectedRunCount + 1, firedAt, id, expectedNextWakeAt, expectedRunCount)
      : this.statement('advanceClaimedTimer').run(nextWakeAt, expectedRunCount + 1, firedAt, id, expectedNextWakeAt, expectedRunCount)
    return result.changes > 0
  }

  /** Active timers whose wake time has passed — the set the evaluator fires. */
  getDueTimers(): Timer[] {
    const now = Date.now()
    // A quiet database keeps the lower bound across polls.
    const stamp = this.changeStamp()
    const nextWake = stamp !== null && this.timerWake?.stamp === stamp
      ? this.timerWake.nextWake
      : this.statement('getNextTimerWake').get() as number | undefined
    if (stamp !== null) this.timerWake = { stamp, nextWake }
    if (nextWake === undefined || nextWake > now) return []
    const rows = this.statement('getDueTimers').all(nextWake, now) as Array<Parameters<AdfDatabase['rowToTimer']>[0]>
    return rows.map((row) => this.rowToTimer(row))
  }

  // ===========================================================================
  // Files Table
  // ===========================================================================

  readFile(path: string): FileEntry | null {
    const row = this.statement('readFile').get(path) as
      | {
          content: Buffer
          mime_type: string | null
          size: number
          protection: FileProtectionLevel
          authorized: number
          created_at: string
          updated_at: string
        }
      | undefined

    if (!row) return null

    return {
      path,
      content: row.content,
      mime_type: row.mime_type ?? undefined,
      size: row.size,
      protection: row.protection,
      authorized: !!row.authorized,
      created_at: row.created_at,
      updated_at: row.updated_at
    }
  }

  writeFile(path: string, content: Buffer, mimeType?: string, protection?: FileProtectionLevel): void {
    const now = new Date().toISOString()
    const size = content.length

    const exists = this.statement('fileExists').get(path)

    if (exists) {
      this.statement('updateFile').run(content, mimeType ?? null, size, now, path)
    } else {
      this.statement('writeFile').run(path, content, mimeType ?? null, size, protection ?? 'none', now, now)
    }
  }

  deleteFile(path: string): boolean {
    const result = this.statement('deleteFile').run(path)
    return result.changes > 0
  }

  /** null means the path is free. Compare BLOB bytes inside SQLite. */
  fileContentEquals(path: string, content: Buffer): boolean | null {
    const result = this.statement('fileContentEquals').get(content.length, content, path) as { same: number } | undefined
    return result ? result.same === 1 : null
  }

  /** Existence without reading the BLOB — the row's content can be megabytes. */
  fileExists(path: string): boolean {
    return this.statement('fileExists').get(path) !== undefined
  }

  getFileMeta(path: string): { path: string; mime_type: string | null; size: number; protection: FileProtectionLevel; authorized: boolean; created_at: string; updated_at: string } | null {
    const row = this.statement('getFileMeta').get(path) as { path: string; mime_type: string | null; size: number; protection: FileProtectionLevel; authorized: number; created_at: string; updated_at: string } | undefined
    if (!row) return null
    return { ...row, authorized: !!row.authorized }
  }

  /**
   * Every file's metadata. The columns follow the content BLOB, so the query
   * reads each file's overflow pages; an unchanged database reuses the rows.
   */
  listFiles(): FileListEntry[] {
    const stamp = this.changeStamp()
    const rows = stamp !== null && this.fileList?.stamp === stamp ? this.fileList.rows : this.statement('listFiles').all()
    if (stamp !== null) this.fileList = { stamp, rows }
    return this.fileListEntries(rows)
  }

  private fileListEntries(rows: unknown[]): FileListEntry[] {
    return (rows as FileListRow[]).map((row) => ({
      path: row.path,
      mime_type: row.mime_type ?? undefined,
      size: row.size,
      protection: row.protection,
      authorized: !!row.authorized,
      created_at: row.created_at,
      updated_at: row.updated_at
    }))
  }

  /** Read only the requested metadata rows, with the exact match count for the footer. */
  listFilePage(prefix: string | undefined, limit: number | undefined): { files: FileListEntry[]; total: number } {
    if ((!prefix && limit === undefined) ||
        (prefix && (!this.usesUtf8 || Buffer.from(prefix).toString('utf8') !== prefix))) {
      // A UTF-16 prefix can end part-way through a surrogate pair. Compare
      // those prefixes in JS because binding them as UTF-8 loses information.
      const matches = prefix ? this.listFiles().filter((row) => row.path.startsWith(prefix)) : this.listFiles()
      return { files: matches.slice(0, limit), total: matches.length }
    }

    const upper = prefix && filePrefixUpperBound(prefix)
    const bounds = prefix ? (upper === undefined ? [prefix] : [prefix, upper]) : []
    const where = prefix ? (bounds.length === 1 ? 'WHERE path >= ?' : 'WHERE path >= ? AND path < ?') : ''
    const maxRows = limit === undefined ? -1 : limit + 1
    // The inner query uses the path index for the range and sorts only rowids.
    // Rowid order matches the unfiltered table scan used by listFiles().
    const query = prefix
      ? `SELECT ${FILE_LIST_COLUMNS} FROM adf_files
          WHERE rowid IN (SELECT rowid FROM adf_files ${where} ORDER BY rowid LIMIT ?)
          ORDER BY rowid`
      : `SELECT ${FILE_LIST_COLUMNS} FROM adf_files ORDER BY rowid LIMIT ?`
    return this.transaction(() => {
      const rows = this.db.prepare(query).all(...bounds, maxRows)
      if (limit === undefined || rows.length <= limit) {
        return { files: this.fileListEntries(rows), total: rows.length }
      }
      const { total } = this.db.prepare(`SELECT COUNT(*) AS total FROM adf_files ${where}`).get(...bounds) as { total: number }
      return { files: this.fileListEntries(rows.slice(0, limit)), total }
    })
  }

  renameFile(oldPath: string, newPath: string): boolean {
    const exists = this.statement('fileExists').get(newPath)
    if (exists) {
      throw new Error(`File already exists: ${newPath}`)
    }
    const now = new Date().toISOString()
    const result = this.statement('renameFile').run(newPath, now, oldPath)
    return result.changes > 0
  }

  /** Move every file under `from/` to `to/`. Both are folder paths without a trailing slash. */
  renameFolder(from: string, to: string): number {
    return this.statement('renameFolder').run({ from, to, now: new Date().toISOString() }).changes
  }

  setFileProtection(path: string, protection: FileProtectionLevel): boolean {
    const now = new Date().toISOString()
    const result = this.statement('setFileProtection').run(protection, now, path)
    return result.changes > 0
  }

  getFileProtection(path: string): FileProtectionLevel | null {
    const row = this.statement('getFileProtection').get(path) as { protection: FileProtectionLevel } | undefined
    return row?.protection ?? null
  }

  getFileAuthorized(path: string): boolean {
    const row = this.statement('getFileAuthorized').get(path) as { authorized: number } | undefined
    return !!row?.authorized
  }

  setFileAuthorized(path: string, authorized: boolean): boolean {
    const now = new Date().toISOString()
    const result = this.statement('setFileAuthorized').run(authorized ? 1 : 0, now, path)
    return result.changes > 0
  }

  // ===========================================================================
  // Tasks
  // ===========================================================================

  insertTask(id: string, tool: string, args: string, origin?: string, requiresAuthorization?: boolean, executorManaged?: boolean, approvalMeta?: string, loop?: string): void {
    this.statement('insertTask').run(id, tool, args, 'pending', Date.now(), origin ?? null, requiresAuthorization ? 1 : 0, executorManaged ? 1 : 0, approvalMeta ?? null, loop ?? null)
  }

  private mapTaskRow(row: Record<string, unknown>): TaskEntry {
    const rawMeta = (row as { approval_meta?: unknown }).approval_meta
    let approvalMeta: TaskEntry['approval_meta']
    if (typeof rawMeta === 'string' && rawMeta.length > 0) {
      try { approvalMeta = JSON.parse(rawMeta) } catch { /* leave undefined on malformed JSON */ }
    }
    return {
      ...row,
      approval_meta: approvalMeta,
      requires_authorization: !!(row as { requires_authorization: number }).requires_authorization,
      executor_managed: !!(row as { executor_managed: number }).executor_managed
    } as TaskEntry
  }

  getTask(id: string): TaskEntry | null {
    const row = this.statement('getTask').get(id) as Record<string, unknown> | undefined
    if (!row) return null
    return this.mapTaskRow(row)
  }

  /** False when nothing changed: the task does not exist or was cancelled (cancelled is final). */
  updateTaskStatus(id: string, status: TaskStatus, result?: string, error?: string): boolean {
    const completedAt = ['completed', 'failed', 'denied', 'cancelled'].includes(status) ? Date.now() : null
    return this.statement('updateTaskStatus').run(status, result ?? null, error ?? null, completedAt, id).changes > 0
  }

  setTaskRequiresAuthorization(id: string, _value: true): void {
    this.statement('setTaskRequiresAuthorization').run(id)
  }

  setTaskExecutorManaged(id: string, _value: true): void {
    this.statement('setTaskExecutorManaged').run(id)
  }

  setTaskApprovalMeta(id: string, approvalMeta: string): void {
    this.statement('setTaskApprovalMeta').run(approvalMeta, id)
  }

  updateTaskArgs(id: string, args: string): void {
    this.statement('updateTaskArgs').run(args, id)
  }

  getTasksByStatus(status: TaskStatus, limit = -1): TaskEntry[] {
    const rows = this.statement('getTasksByStatus').all(status, limit) as Record<string, unknown>[]
    return rows.map(r => this.mapTaskRow(r))
  }

  getAllTasks(limit: number = 200): TaskEntry[] {
    const rows = this.statement('getAllTasks').all(limit) as Record<string, unknown>[]
    return rows.map(r => this.mapTaskRow(r))
  }

  // ===========================================================================
  // Logs
  // ===========================================================================

  insertLog(level: string, origin: string | null, event: string | null, target: string | null, message: string, data?: unknown, loop?: string): void {
    this.statement('insertLog').run(level, origin, event, target, message, data ? JSON.stringify(data) : null, Date.now(), loop ?? null)
  }

  getLogs(limit: number = 500): Array<{ id: number; level: string; origin: string | null; event: string | null; target: string | null; message: string; data: string | null; created_at: number }> {
    return this.statement('getLogs').all(limit) as Array<{ id: number; level: string; origin: string | null; event: string | null; target: string | null; message: string; data: string | null; created_at: number }>
  }

  /**
   * Rows after `afterId`, oldest first, capped at `limit`. Consumers poll with
   * the highest id they received, so a capped page just catches up on the next
   * poll instead of materializing an unbounded backlog in one call.
   */
  getLogsAfterId(afterId: number, limit: number = AdfDatabase.MAX_LOGS_AFTER_ID): Array<{ id: number; level: string; origin: string | null; event: string | null; target: string | null; message: string; data: string | null; created_at: number }> {
    return this.statement('getLogsAfterId').all(afterId, limit) as Array<{ id: number; level: string; origin: string | null; event: string | null; target: string | null; message: string; data: string | null; created_at: number }>
  }

  clearLogs(): void {
    this.statement('clearLogs').run()
  }

  trimLogs(maxRows: number): void {
    this.statement('trimLogs').run(maxRows)
  }

  // ===========================================================================
  // Direct SQL Execution (for db_query / db_execute tools)
  // ===========================================================================

  /**
   * List all user-created (local_*) tables plus the adf_audit table.
   */
  listLocalTables(): Array<{ name: string; row_count: number }> {
    const tables = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'local_%' OR name = 'adf_audit') ORDER BY name")
      .all() as Array<{ name: string }>

    return tables.map((t) => {
      const countRow = this.db.prepare(`SELECT COUNT(*) as count FROM "${t.name}"`).get() as { count: number }
      return { name: t.name, row_count: countRow.count }
    })
  }

  /**
   * Drop a user-created local_* table.
   */
  dropLocalTable(name: string): boolean {
    if (!name.startsWith('local_') || /[^a-zA-Z0-9_]/.test(name)) return false
    this.localWrites++
    this.db.prepare(`DROP TABLE IF EXISTS "${name}"`).run()
    return true
  }

  /**
   * Statically analyse what a statement actually touches, so table-access
   * rules bind to the resolved objects rather than to source text (which
   * quoting, aliases, views, subqueries and CTEs all defeat).
   *
   * The statement is prepared (validating syntax and giving `readonly`), then
   * EXPLAINed: every OpenRead/OpenWrite opcode names a b-tree root page, which
   * `sqlite_master.rootpage` maps back to the owning table — including the base
   * table behind a view or alias, and any table reached through a subquery.
   * Virtual tables (pragma_*, fts5, vec0, json_each, dbstat) don't open a root
   * page, so `usesVirtualTable` flags their presence. A virtual table's own
   * reads of real tables (e.g. an external-content FTS index) run through its
   * internal statements and never appear here — callers must police what a
   * virtual table may point at when it is created (see db_execute).
   * OpenWrite with OPFLAG_P2ISREG (CREATE ... AS SELECT) carries a register
   * number in P2, not a root page, and is skipped: the page it opens is
   * allocated at run time and is the new table itself.
   */
  analyzeStatement(
    sql: string,
    params?: unknown[]
  ): StatementAnalysis {
    const stmt = this.db.prepare(sql)
    const readonly = stmt.readonly

    // A user-supplied EXPLAIN / EXPLAIN QUERY PLAN never opens the tables it
    // reports on — it emits the plan as rows. Analyse the underlying statement
    // so its real table access is still policed (and we don't EXPLAIN an
    // EXPLAIN, which is a syntax error).
    const core = sql.replace(/^\s*explain\s+(query\s+plan\s+)?/i, '')

    // Map every known b-tree root page to its owning table name.
    const rootToTable = new Map<number, string>()
    rootToTable.set(1, 'sqlite_master')
    const schema = this.db.prepare('SELECT type, name, tbl_name, rootpage, sql FROM sqlite_master').all() as SchemaRow[]
    for (const row of schema) {
      if (row.rootpage) rootToTable.set(row.rootpage, row.tbl_name)
    }

    const reads = new Set<string>()
    const writes = new Set<string>()
    let usesVirtualTable = false

    // EXPLAIN opcodes are independent of bind values, but the EXPLAINed
    // statement inherits the inner statement's parameters, so bind them.
    const explain = this.db.prepare('EXPLAIN ' + core)
    const program = (params && params.length ? explain.all(...params) : explain.all()) as Opcode[]
    for (const op of program) {
      if (op.opcode === 'OpenRead' || op.opcode === 'OpenWrite') {
        if (op.p5 & OPFLAG_P2ISREG) continue
        const name = rootToTable.get(op.p2)
        if (name) (op.opcode === 'OpenWrite' ? writes : reads).add(name.toLowerCase())
      } else if (op.opcode === 'Clear' || op.opcode === 'Destroy') {
        // DELETE without a WHERE and DROP never open the table.
        const name = rootToTable.get(op.p1)
        if (name) writes.add(name.toLowerCase())
      } else if (op.opcode === 'VOpen' || op.opcode === 'VFilter' || op.opcode === 'VUpdate') {
        usesVirtualTable = true
      }
    }

    return { readonly, reads, writes, usesVirtualTable, program, schema }
  }

  /**
   * Execute a read-only SQL query. Only allows SELECT on approved tables.
   */
  querySQL(sql: string, params?: unknown[]): unknown[] {
    const stmt = this.db.prepare(sql)
    // Callers normally restrict this to SELECT, but RETURNING can write too.
    if (!stmt.readonly) {
      this.assistantTokenCache = null
      this.localWrites++
    }
    return params ? stmt.all(...params) : stmt.all()
  }

  /**
   * The first `limit` rows of a read-only query and its full row count, in
   * one read transaction so both see the same data.
   */
  querySQLPreview(sql: string, params: unknown[] | undefined, limit: number): { rows: unknown[]; total: number } {
    const stmt = this.db.prepare(sql)
    if (!stmt.readonly) throw new Error('Query preview requires a read-only statement')
    return this.transaction(() => previewRows(this.db, sql, params ?? [], limit))
  }

  /** Changes with every schema change, by any connection. */
  schemaVersion(): number {
    return this.db.pragma('schema_version', { simple: true }) as number
  }

  /**
   * Whether another connection sees what this one does. Not inside a
   * transaction, nor in memory, nor when the file could not be put in WAL
   * mode (there a reader would also block this connection's writes).
   */
  canReadElsewhere(): boolean {
    return !this.db.inTransaction && this.db.pragma('journal_mode', { simple: true }) === 'wal'
  }

  /**
   * querySQLPreview (querySQL without a `limit`) in a separate process, off
   * the event loop: see db-reader.ts. The caller has checked `sql` against
   * `schemaVersion` and that it is read-only, and canReadElsewhere().
   */
  readElsewhere(
    sql: string, params: unknown[] | undefined, limit: number | undefined, schemaVersion: number, opts?: DbReadOptions,
  ): Promise<DbReadOutcome> {
    const counters = this.db.prepare('SELECT changes(), total_changes(), last_insert_rowid()').safeIntegers().raw().get() as bigint[]
    return readElsewhere(AdfDatabase.canonicalKey(this.filePath), {
      path: this.filePath, sql, params, limit, schemaVersion, counters, vecPath: vecExtensionPath(),
    }, opts)
  }

  /**
   * Execute a write SQL statement. Only for local_* tables (enforced by tool).
   */
  executeSQL(sql: string, params?: unknown[], verify?: WriteCheck): { changes: number } {
    const run = (): { changes: number } => {
      const stmt = this.db.prepare(sql)
      // This public low-level path can bypass the typed loop mutation helpers.
      this.assistantTokenCache = null
      this.localWrites++
      const result = params ? stmt.run(...params) : stmt.run()
      verify?.((query, args) => this.db.prepare(query).all(...args))
      return { changes: result.changes }
    }
    return verify ? this.db.transaction(run)() : run()
  }

  /** Writes to local_* tables through this connection: with dataVersion(), whether those tables may have changed. */
  private localWrites = 0

  /** Set while one runs. The writes asked for after it wait for this, so they land in the order they were asked for. */
  slowWrite: Promise<void> | null = null

  async asSlowWrite<T>(run: () => Promise<T>): Promise<T> {
    const running = run()
    this.slowWrite = running.then(() => {}, () => {})
    try {
      return await running
    } finally {
      this.slowWrite = null
    }
  }

  /** Whether executeSQL(sql) holds up the event loop only briefly, as far as that can be told (see statement-cost.ts). */
  isQuickWrite(sql: string, params: unknown[] | undefined, { program, schema, reads, writes }: StatementAnalysis): boolean {
    try {
      const fires = new Set(program.filter((op) => op.opcode === 'Init').map((op) => op.p4))
      const involved = schema.filter((row) => !row.tbl_name.startsWith('adf_') && (row.type === 'trigger' ? fires.has(`-- TRIGGER ${row.name}`)
        : row.type === 'view' || reads.has(row.tbl_name.toLowerCase()) || writes.has(row.tbl_name.toLowerCase())))
      const named = [sql, ...involved.map((row) => row.sql ?? '')].join('\n').toLowerCase()
      const virtual = schema.filter((row) => row.type === 'table' && row.rootpage === 0 && named.includes(row.name.toLowerCase()))
      const pages = this.db.pragma('page_count', { simple: true }) as number
      const file = { rows: pages, bytes: pages * (this.db.pragma('page_size', { simple: true }) as number) }
      const rows = new Map<string, number>()
      const bytes = new Map<string, number>()
      // First with the size of the file for that of each table: adding up the rows takes time, and often it makes no difference.
      return [false, true].some((addUp) => {
        const size = (name: string): Size => {
          if (!rows.has(name)) rows.set(name, this.maxRows(name))
          const most = rows.get(name)!
          if (!addUp || most > MAX_ROWS) return { rows: most, bytes: file.bytes }
          if (!bytes.has(name)) bytes.set(name, this.tableBytes(name, most))
          return { rows: most, bytes: bytes.get(name)! }
        }
        return runsInPlace(program, {
          text: [sql, ...[...involved, ...virtual].map((row) => row.sql ?? '')].join('\n'),
          params: params ?? [],
          table: (rootPage) => {
            const name = rootPage === 1 ? 'sqlite_master' : schema.find((row) => row.rootpage === rootPage)!.tbl_name
            return { ...size(name), ofSqlite: name.startsWith('sqlite_') }
          },
          virtualTables: () => {
            if (virtual.length === 0) return file // dbstat has a row for each page, and a pragma fewer.
            // Where they keep their rows, and what the DDL names: the text of an FTS table can be in another one.
            const stores = schema.filter((row) => row.type === 'table' && row.rootpage && virtual.some((v) =>
              row.name.toLowerCase().startsWith(`${v.name.toLowerCase()}_`) || v.sql!.toLowerCase().includes(row.name.toLowerCase()))).map((row) => size(row.name))
            return { rows: Math.max(0, ...stores.map((s) => s.rows)), bytes: Math.min(file.bytes, stores.reduce((sum, s) => sum + s.bytes, 0)) }
          },
        })
      })
    } catch (err) {
      console.warn('[AdfDatabase] Could not tell how long a statement takes:', err)
      return false
    }
  }

  /** An upper bound that takes no time to find: exact for a small table, otherwise what its rowids span. */
  private maxRows(table: string): number {
    const name = `"${table.replace(/"/g, '""')}"`
    const small = 20_000
    const rows = this.db.prepare(`SELECT count(*) FROM (SELECT 1 FROM ${name} LIMIT ${small + 1})`).pluck().get() as number
    if (rows <= small) return rows
    const columns = this.db.pragma(`table_info(${name})`) as Array<{ name: string }>
    if (columns.some((c) => c.name.toLowerCase() === '_rowid_')) return UNKNOWN.rows
    try {
      return this.db.prepare(`SELECT (SELECT max(_rowid_) FROM ${name}) - (SELECT min(_rowid_) FROM ${name}) + 1`).pluck().get() as number
    } catch {
      return UNKNOWN.rows // WITHOUT ROWID
    }
  }

  /** Reads the size of each value, which octet_length() does without loading it. Of a row, the file also stores a header. */
  private tableBytes(table: string, rows: number): number {
    const quote = (name: string): string => `"${name.replace(/"/g, '""')}"`
    const columns = this.db.pragma(`table_info(${quote(table)})`) as Array<{ name: string }>
    const sums = this.db.prepare(`SELECT ${columns.map((c) => `sum(octet_length(${quote(c.name)}))`).join(', ')} FROM ${quote(table)}`).raw().get() as Array<number | null>
    return sums.reduce<number>((total, n) => total + (n ?? 0), rows * (16 + 9 * columns.length))
  }

  /**
   * executeSQL for a statement that may be slow: it runs in a separate process
   * on a copy of its tables, and only the changed rows are written here (see
   * db-trial.ts). The caller has checked `sql` against `schemaVersion`, with
   * `analysis` as the result, and that canReadElsewhere(). `confirm` is asked
   * again right before the rows go in. 'retry': check and start over, with
   * the next `attempt`. `opts.verify`: as in executeSQL.
   */
  async executeElsewhere(
    sql: string, params: unknown[] | undefined, analysis: StatementAnalysis, schemaVersion: number,
    confirm: () => boolean, attempt: number, opts: DbReadOptions & { verify?: WriteCheck } = {},
  ): Promise<DbWriteOutcome> {
    if (readsSchema(sql, analysis)) {
      return { status: 'error', message: 'this statement may be slow, and reads the schema (sqlite_master, dbstat or a pragma) as well. First put what it needs from there into a local_* table, with a statement of its own.' }
    }
    // The tables changed during the first attempt, or something else in the file did: from now on, look which.
    const busy = attempt > 0
    const seen = { dataVersion: this.dataVersion(), localWrites: this.localWrites, wal: busy ? WalMark.take(this.db, this.filePath) : null }
    const allowed = (): boolean => !this.closed && this.schemaVersion() === schemaVersion && confirm()
    const unchanged = (pages: number[] | null): boolean => !this.closed && this.schemaVersion() === schemaVersion
      && ((this.dataVersion() === seen.dataVersion && this.localWrites === seen.localWrites) || (pages !== null && seen.wal?.wrote(pages) === false))
    const request = {
      path: this.filePath, sql, params, writes: [...analysis.writes], usesVirtualTable: analysis.usesVirtualTable, schemaVersion,
      encoding: this.db.pragma('encoding', { simple: true }) as string,
      pageSize: this.db.pragma('page_size', { simple: true }) as number,
      counters: this.db.prepare('SELECT changes(), last_insert_rowid()').safeIntegers().raw().get() as bigint[],
      vecPath: vecExtensionPath(), maxGrowthBytes: MAX_GROWTH_BYTES, maxMemoryBytes: MAX_MEMORY_BYTES,
      repeatWithinMs: REPEAT_WITHIN_MS, wantPages: busy,
    }
    const dir = await createTrialDir()
    try {
      const space = await maxCopyBytes(dir)
      if (this.closed) return { status: 'retry' }
      const trial = await tryElsewhere(AdfDatabase.canonicalKey(this.filePath), { ...request, dir, memoryNote: memoryNote(dir), maxCopyBytes: space }, opts)
      if (trial.status !== 'ran') return trial
      // Another program can hold the write lock: wait for it as busy_timeout would, but not on the event loop.
      for (const deadline = Date.now() + 5000; ; await new Promise((resolve) => setTimeout(resolve, 20))) {
        if (opts.signal?.aborted) return { status: 'error', message: 'the statement was stopped' }
        if (!allowed()) return { status: 'retry' }
        if (trial.result === null) return { status: 'ok', changes: this.executeSQL(sql, params, opts.verify).changes }
        const { pages, error, changes } = trial.result
        // Also when it failed: that may have been about data which is gone.
        if (!unchanged(pages)) return { status: 'retry' }
        const applied = this.applyTrial(trial.result, () => unchanged(pages), opts.verify)
        if (applied === 'busy' && Date.now() < deadline) continue
        if (applied === 'busy') return { status: 'error', message: 'SqliteError: database is locked' }
        if (applied === 'stale') return { status: 'retry' }
        return error !== null ? { status: 'error', message: error } : { status: 'ok', changes }
      }
    } finally {
      void removeTrialDir(dir)
    }
  }

  /**
   * Bring the rows a trial changed into this file, in one transaction. On a
   * connection of its own: it writes the storage of FTS and vector tables
   * directly, and their modules notice that only when another connection did it.
   */
  private applyTrial(trial: DbTrialResult, unchanged: () => boolean, verify?: WriteCheck): 'applied' | 'stale' | 'busy' {
    if (trial.steps.length > 0) {
      const db = new Database(this.filePath, { fileMustExist: true })
      try {
        db.unsafeMode(true)
        db.pragma('busy_timeout = 0')
        db.pragma('synchronous = NORMAL')
        db.pragma('cache_size = -65536')
        db.pragma('temp_store = MEMORY')
        // The checkpoint is left to the next commit, so as not to add to this one.
        db.pragma('wal_autocheckpoint = 0')
        // The trial has enforced both; the rows below are its outcome.
        db.pragma('foreign_keys = OFF')
        db.pragma('ignore_check_constraints = ON')
        db.loadExtension(vecExtensionPath())
        db.prepare('ATTACH ? AS trial').run(trial.file)
        try {
          db.exec('BEGIN IMMEDIATE')
        } catch (err) {
          if ((err as { code?: string }).code?.startsWith('SQLITE_BUSY')) return 'busy'
          throw err
        }
        // From here on nobody else can write.
        if (!unchanged()) return 'stale'
        for (const step of trial.steps) db.prepare(step).run()
        verify?.((query, args) => db.prepare(query).all(...args))
        db.exec('COMMIT')
      } finally {
        db.close()
      }
    }
    this.assistantTokenCache = null
    this.localWrites++
    if (trial.error === null || trial.steps.length > 0) this.setCounters(trial)
    return 'applied'
  }

  /** Make changes() and last_insert_rowid() on this connection return what the trial's do. */
  private setCounters(trial: DbTrialResult): void {
    try {
      this.db.prepare('ATTACH ? AS adf_trial').run(trial.file)
      try {
        this.db.prepare('INSERT INTO adf_trial.adf_one (rowid) VALUES (?)').run(trial.counters[1])
        this.db.exec('DELETE FROM adf_trial.adf_many')
      } finally {
        this.db.exec('DETACH adf_trial')
      }
    } catch (err) {
      // The write itself is done.
      console.warn('[AdfDatabase] Could not set changes() after a write:', err)
    }
  }

  // ===========================================================================
  // Convenience Methods for Document/Mind
  // ===========================================================================

  getDocument(): { path: string; content: string } | null {
    const row = this.statement('getDocumentFile').get() as
      | { path: string; content: Buffer }
      | undefined
    if (!row) return null
    return { path: row.path, content: row.content.toString('utf-8') }
  }

  setDocument(content: string, path?: string): void {
    const targetPath = path ?? 'README.md'
    const mimeType = this.getMimeTypeForPath(targetPath)
    this.writeFile(targetPath, Buffer.from(content, 'utf-8'), mimeType, 'no_delete')
  }

  getMind(): string {
    const entry = this.readFile('mind.md')
    return entry?.content.toString('utf-8') ?? ''
  }

  setMind(content: string): void {
    this.writeFile('mind.md', Buffer.from(content, 'utf-8'), 'text/markdown', 'no_delete')
  }

  private getMimeTypeForPath(path: string): string {
    const ext = path.split('.').pop()?.toLowerCase()
    const mimeTypes: Record<string, string> = {
      md: 'text/markdown',
      txt: 'text/plain',
      json: 'application/json',
      js: 'text/javascript',
      ts: 'text/typescript',
      py: 'text/x-python',
      html: 'text/html',
      css: 'text/css'
    }
    return mimeTypes[ext ?? ''] ?? 'application/octet-stream'
  }

  // ===========================================================================
  // Lifecycle
  // ===========================================================================

  /** Create a pre-destructive-operation backup of this database. */
  backupBeforeDestructive(): Promise<string> {
    return AdfDatabase.backupBeforeDestructive(this.db, this.filePath)
  }

  checkpoint(): void {
    // A running query would keep part of the WAL out of the file the caller
    // is about to copy or move, after blocking here for busy_timeout. It
    // starts over once its process is gone.
    const file = AdfDatabase.canonicalKey(this.filePath)
    if (dbReadInFlight(file)) stopDbReaders(file)
    // Nor wait for a copy being made: what is left in the WAL is folded in
    // by the next checkpoint, or by close(), which interrupts the copy.
    if (copyInFlight(file)) return this.checkpointPassive()
    this.db.pragma('wal_checkpoint(TRUNCATE)')
  }

  /** Non-blocking checkpoint — flushes WAL to main DB without waiting for readers. */
  checkpointPassive(): void {
    this.db.pragma('wal_checkpoint(PASSIVE)')
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.assistantTokenCache = null
    const remaining = AdfDatabase.decrementOpen(this.filePath)
    // Loaded media of a file no connection holds any more is dead weight.
    if (remaining === 0) this.getFileRefRegistry().media.clear()
    if (remaining === 0) interruptCopies(AdfDatabase.canonicalKey(this.filePath))
    // Query readers must be gone first: this must be the last connection for
    // SQLite to remove the sidecars, and on Windows an open handle keeps the
    // file from being moved or deleted.
    if (remaining === 0 && stopDbReaders(AdfDatabase.canonicalKey(this.filePath))) this.awaitSoleConnection()
    // Clean-shutdown marker: MUST be the last write before the connection
    // closes. Its presence lets the next open() skip the full O(file-size)
    // integrity_check (see open()). If this session crashes instead of
    // reaching here, the marker stays absent (open() deleted it) and the next
    // open runs the full check. Callers that need durability (AdfWorkspace)
    // checkpoint BEFORE calling close(); sqlite also auto-checkpoints on the
    // last connection close, folding this marker into the main file.
    //
    // Only the LAST in-process connection writes the marker: while other
    // in-process connections are still open the file is still being written,
    // so certifying it clean now would let a later crash of those connections
    // masquerade as a clean shutdown. Cross-process last-ness is unknowable
    // here; that residual risk is bounded by open() checkpointing its marker
    // deletion into the main file and by the quick_check that open() runs
    // whenever the marker is present alongside live -wal/-shm sidecars.
    if (remaining === 0) {
      try {
        this.db.prepare(
          "INSERT INTO adf_meta (key, value, protection) VALUES (?, ?, 'readonly') ON CONFLICT(key) DO UPDATE SET value = excluded.value"
        ).run(CLEAN_CLOSE_META_KEY, new Date().toISOString())
      } catch { /* never let the marker block a close (e.g. readonly volume) */ }
    }
    this.db.close()
    // Deliberately NO manual -wal/-shm unlink here. SQLite itself removes the
    // sidecars when the genuinely-LAST connection (across ALL processes)
    // closes. A manual unlink keyed on the per-process refcount would delete
    // the WAL out from under another process's live connection — POSIX unlink
    // succeeds silently and every frame that process writes afterwards goes to
    // a deleted inode, i.e. guaranteed data loss. Orphaned sidecars from
    // crashes are handled by cleanupOrphanedWalFiles() instead.
  }

  /**
   * Wait for the readers close() just killed to let go of the file: the
   * exclusive lock is free once their handles are. Gives up after two seconds,
   * as when another program has the file open.
   */
  private awaitSoleConnection(): void {
    try {
      this.db.pragma('busy_timeout = 2000')
      this.db.pragma('locking_mode = EXCLUSIVE')
      this.db.exec('BEGIN IMMEDIATE; COMMIT')
    } catch {
      try { this.db.pragma('locking_mode = NORMAL') } catch { /* closing anyway */ }
    }
  }

  getFilePath(): string {
    return this.filePath
  }
}
