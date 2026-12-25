import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { Tool, ToolCallContext } from '../tool.interface'
import type { AdfWorkspace } from '../../adf/adf-workspace'
import type { StatementAnalysis, WriteCheck } from '../../adf/adf-database'
import type { ToolResult, ToolProviderFormat } from '../../../shared/types/tool.types'
import { sanitizeSQL } from './sql-sanitizer'
import { emitUmbilicalEvent } from '../../runtime/emit-umbilical'
import { liveExecutionTimeout } from '../../runtime/live-execution-timeout'

const InputSchema = z.object({
  sql: z.string().describe(
    'INSERT, UPDATE, DELETE, CREATE TABLE, CREATE VIRTUAL TABLE, or DROP TABLE on local_* tables only. ' +
    'Example: "CREATE TABLE local_notes (id INTEGER PRIMARY KEY, topic TEXT, body TEXT)", ' +
    '"INSERT INTO local_notes (topic, body) VALUES (?, ?)", ' +
    '"CREATE VIRTUAL TABLE local_embeddings USING vec0(embedding float[384])"'
  ),
  params: z.array(z.unknown()).optional().describe('Bind parameters for the statement.')
})

const IDENTIFIER = '(?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|\\[(?:[^\\]]|\\]\\])*\\]|[a-z_][a-z0-9_]*)'

function normalizeIdentifier(identifier: string): string {
  const trimmed = identifier.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/""/g, '"')
  }
  if (trimmed.startsWith('`') && trimmed.endsWith('`')) {
    return trimmed.slice(1, -1).replace(/``/g, '`')
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1).replace(/\]\]/g, ']')
  }
  return trimmed
}

export function extractTableName(sql: string): string | null {
  const normalized = sql.trim().toLowerCase()
  const patterns = [
    new RegExp(String.raw`^insert\s+(?:or\s+\w+\s+)?into\s+(${IDENTIFIER})`),
    new RegExp(String.raw`^update\s+(?:or\s+\w+\s+)?(${IDENTIFIER})`),
    new RegExp(String.raw`^delete\s+from\s+(${IDENTIFIER})`),
    new RegExp(String.raw`^drop\s+table\s+(?:if\s+exists\s+)?(${IDENTIFIER})`),
    new RegExp(String.raw`^create\s+(?:virtual\s+)?table\s+(?:if\s+not\s+exists\s+)?(${IDENTIFIER})`)
  ]

  for (const pattern of patterns) {
    const match = normalized.match(pattern)
    if (match?.[1]) return normalizeIdentifier(match[1])
  }
  return null
}

/** Virtual table modules db_execute may create. Others (fts5vocab, dbstat,
 *  csv, ...) read objects outside the table being created. */
const VTAB_MODULES = new Set(['fts5', 'fts4', 'fts3', 'vec0', 'rtree'])

/** Split a module argument list on top-level commas, keeping quoted parts whole. */
function splitVtabArgs(args: string): string[] {
  const out: string[] = []
  let cur = ''
  let depth = 0
  let quote: string | null = null
  for (const ch of args) {
    if (quote) {
      cur += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch
    else if (ch === '[') quote = ']'
    else if (ch === '(') depth++
    else if (ch === ')') depth--
    else if (ch === ',' && depth === 0) {
      out.push(cur)
      cur = ''
      continue
    }
    cur += ch
  }
  out.push(cur)
  return out
}

/** Replace SQL comments with a space, keeping quoted parts whole. */
function stripComments(sql: string): string {
  return sql.replace(/'[^']*'|"[^"]*"|`[^`]*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g,
    part => part.startsWith('--') || part.startsWith('/*') ? ' ' : part)
}

/**
 * Whether a module option sets the content table. FTS5 takes any prefix of an
 * option name and tries `content` before `contentless_*` and `content_rowid`,
 * so every shorter form is `content`; those two need a letter past it.
 */
function isContentOption(name: string): boolean {
  return name !== '' && 'content'.startsWith(name)
}

/**
 * Reject a CREATE VIRTUAL TABLE that would read tables other than its own.
 * An external-content FTS index reads its content table through internal
 * statements that EXPLAIN never shows, so `content='adf_identity'` (or a
 * quoted variant, which sanitizeSQL blanks) would surface the rows through
 * a local_* name. Runs on the raw SQL. Returns an error message, or the
 * content tables named so the caller can check they aren't views.
 */
export function checkVirtualTable(sql: string): { error: string } | { contentTables: string[] } {
  const contentTables: string[] = []
  // The table name is matched as an identifier: a quoted one can contain
  // anything, "using" and parentheses included.
  const m = stripComments(sql).match(new RegExp(
    String.raw`^\s*create\s+virtual\s+table\s+(?:if\s+not\s+exists\s+)?${IDENTIFIER}\s*using\s+([a-z0-9_]+)\s*(?:\(([\s\S]*)\))?\s*;?\s*$`, 'i'))
  if (!m) return { error: 'Could not parse CREATE VIRTUAL TABLE.' }
  const module = m[1].toLowerCase()
  if (!VTAB_MODULES.has(module)) {
    return { error: `Virtual table module "${module}" is not allowed. Supported: ${[...VTAB_MODULES].join(', ')}.` }
  }
  for (const arg of splitVtabArgs(m[2] ?? '')) {
    const opt = arg.match(/^\s*['"`[]?([a-z0-9_]*)['"`\]]?\s*=\s*([\s\S]*)$/i)
    if (!opt) continue
    const target = normalizeIdentifier(opt[2].trim().replace(/^'([\s\S]*)'$/, '"$1"')).toLowerCase()
    // No option of any module has a reason to name a system table.
    if (/^(?:adf|sqlite)_/.test(target)) return { error: `Option "${opt[1]}" cannot name a system table (got "${target}").` }
    if (!isContentOption(opt[1].toLowerCase()) || target === '') continue
    if (!target.startsWith('local_')) return { error: `content= must name a local_* table (got "${target}").` }
    contentTables.push(target)
  }
  return { contentTables }
}

/**
 * What a new table may refer to. Checked on the parsed schema, wherever the
 * table is made: a quoted parent name is not in the sanitized text.
 */
const referencesOnlyLocal = (tableName: string): WriteCheck => (query) => {
  const parents = query('SELECT "table" AS parent FROM pragma_foreign_key_list(?)', [tableName]) as Array<{ parent: string }>
  const foreign = parents.find(({ parent }) => !parent.toLowerCase().startsWith('local_'))
  if (foreign) throw new Error(`a foreign key may only reference a local_* table ("${foreign.parent}")`)
}

/** Runs of one slow statement, each after a new check: its tables can change before it is done. */
const MAX_ATTEMPTS = 5

/** Whoever asked for the statement has been told that it did not run. */
const STOPPED: ToolResult = { content: 'SQL error: the statement was stopped', isError: true }

export class DbExecuteTool implements Tool {
  readonly name = 'db_execute'
  readonly description =
    'Execute a write SQL statement (INSERT/UPDATE/DELETE/CREATE TABLE/CREATE VIRTUAL TABLE/DROP TABLE) on local_* tables only. ' +
    'Cannot modify adf_* system tables. Supports vec0 virtual tables for vector search.'
  readonly inputSchema = InputSchema
  readonly category = 'database' as const

  async execute(input: unknown, workspace: AdfWorkspace, call?: ToolCallContext): Promise<ToolResult> {
    const { sql, params } = input as z.infer<typeof InputSchema>

    const trimmed = sql.trim().toLowerCase()

    // Block SELECT (use db_query)
    if (trimmed.startsWith('select')) {
      return { content: 'Use db_query for SELECT statements.', isError: true }
    }

    // Only allow known write verbs — blocks ATTACH, DETACH, ALTER, PRAGMA, VACUUM, etc.
    const ALLOWED_VERBS = ['insert', 'update', 'delete', 'create', 'drop']
    if (!ALLOWED_VERBS.some(v => trimmed.startsWith(v))) {
      return { content: 'Only INSERT, UPDATE, DELETE, CREATE TABLE, and DROP TABLE statements are allowed.', isError: true }
    }

    // Sanitize: strip comments and string literals for safe validation
    const { sanitized, error: sanitizeError } = sanitizeSQL(trimmed)
    if (sanitizeError) {
      return { content: sanitizeError, isError: true }
    }
    const sanitizedTrimmed = sanitized.trim()
    const verb = sanitizedTrimmed.match(/^([a-z]+)/)?.[1]?.toUpperCase() ?? ''
    const tableName = extractTableName(sanitizedTrimmed)

    // Validate against sanitized SQL (comments/literals removed)
    if (sanitizedTrimmed.includes('adf_')) {
      return { content: 'Cannot modify adf_* system tables. Only local_* tables are allowed.', isError: true }
    }

    let contentTables: string[] = []
    if (sanitizedTrimmed.startsWith('create')) {
      if (!tableName?.startsWith('local_')) {
        return { content: 'CREATE TABLE must use the local_ prefix (e.g. local_my_data).', isError: true }
      }
      if (/^create\s+virtual\b/.test(sanitizedTrimmed)) {
        const vtab = checkVirtualTable(sql)
        if ('error' in vtab) return { content: vtab.error, isError: true }
        contentTables = vtab.contentTables
      }
    }

    if (sanitizedTrimmed.startsWith('drop')) {
      if (!tableName?.startsWith('local_')) {
        return { content: 'DROP TABLE is only allowed on local_* tables.', isError: true }
      }
    }

    if (sanitizedTrimmed.startsWith('insert') || sanitizedTrimmed.startsWith('update') || sanitizedTrimmed.startsWith('delete')) {
      if (!tableName?.startsWith('local_')) {
        return { content: 'Write operations are only allowed on local_* tables.', isError: true }
      }
    }

    const isAuthorized = (input as Record<string, unknown>)?._authorized === true
    const check = () => this.checkAccess(sql, params, workspace, { sanitized: sanitizedTrimmed, verb, tableName, contentTables, isAuthorized })
    const verify = verb === 'CREATE' && tableName ? referencesOnlyLocal(tableName) : undefined
    try {
      // A slow write that was asked for earlier goes first.
      if (workspace.canReadElsewhere()) {
        for (let earlier = workspace.slowWrite(); earlier; earlier = workspace.slowWrite()) await untilAborted(earlier, call?.signal)
      }
      if (call?.signal?.aborted) return STOPPED
      const access = check()
      if ('denied' in access) return access.denied
      // Quick, or only this connection can do it.
      if (workspace.isQuickWrite(sql, params, access.analysis) || !workspace.canReadElsewhere()) {
        return this.report(sql, params, workspace.executeSQL(sql, params, verify).changes)
      }
      return await workspace.asSlowWrite(() => this.executeSlow(sql, params, workspace, check, verify, call?.signal))
    } catch (error) {
      return { content: `SQL error: ${String(error)}`, isError: true }
    }
  }

  /** In a process of its own, so it can be stopped and holds up nobody else. */
  private async executeSlow(
    sql: string, params: unknown[] | undefined, workspace: AdfWorkspace,
    check: () => { denied: ToolResult } | { analysis: StatementAnalysis }, verify: WriteCheck | undefined, signal: AbortSignal | undefined,
  ): Promise<ToolResult> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      if (signal?.aborted) return STOPPED
      const schemaVersion = workspace.schemaVersion()
      const access = check()
      if ('denied' in access) return access.denied
      const write = await workspace.executeElsewhere(sql, params, access.analysis, schemaVersion, () => !('denied' in check()), attempt, {
        timeoutMs: liveExecutionTimeout(workspace)(),
        signal,
        verify,
      })
      if (write.status === 'ok') return this.report(sql, params, write.changes)
      if (write.status === 'error') return { content: `SQL error: ${write.message}`, isError: true }
      if (write.status === 'unavailable') {
        if (signal?.aborted) return STOPPED
        const still = check()
        return 'denied' in still ? still.denied : this.report(sql, params, workspace.executeSQL(sql, params, verify).changes)
      }
    }
    return { content: 'SQL error: the tables kept changing while the statement ran. Try again.', isError: true }
  }

  private report(sql: string, params: unknown[] | undefined, changes: number): ToolResult {
    emitUmbilicalEvent({
      event_type: 'db.write',
      payload: { sql, params: params ?? [], changes }
    })
    return { content: JSON.stringify({ changes }), isError: false }
  }

  /** What depends on the schema and the config: the refusal, or what the statement touches. */
  private checkAccess(
    sql: string, params: unknown[] | undefined, workspace: AdfWorkspace,
    { sanitized, verb, tableName, contentTables, isAuthorized }: { sanitized: string; verb: string; tableName: string | null; contentTables: string[]; isAuthorized: boolean },
  ): { denied: ToolResult } | { analysis: StatementAnalysis } {
    const denied = (content: string) => ({ denied: { content, isError: true } })

    // A local_* view could itself select from adf_*; the index would read
    // through it unseen. Content tables must be real tables.
    for (const t of contentTables) {
      const rows = workspace.querySQL('SELECT type FROM sqlite_master WHERE lower(name) = ?', [t]) as Array<{ type: string }>
      if (rows.some(r => r.type !== 'table')) {
        return denied(`content= must name a table, not a ${rows[0].type} ("${t}").`)
      }
    }

    // Fail-closed enforcement on the objects the statement actually touches,
    // resolved statically. Text checks above are defeated by quoted identifiers
    // (SQLite accepts 'adf_identity' as a table name, and sanitizeSQL blanks it
    // as a string literal), so CREATE local_x AS SELECT * FROM 'adf_identity'
    // reaches here with a clean-looking sanitized string. Mapping opened root
    // pages back to their tables catches the real read/write targets:
    //   - no adf_* table may be read or written (blocks CTAS exfil into local_*)
    //   - every write target must be a local_* table (or an internal
    //     sqlite_* b-tree touched as DDL/autoincrement bookkeeping)
    const analysis = workspace.analyzeSQL(sql, params)
    const adf = [...analysis.reads, ...analysis.writes].find(t => t.startsWith('adf_'))
    if (adf) {
      return denied(`Cannot access adf_* system tables from db_execute ("${adf}"). Only local_* tables are allowed.`)
    }
    const badWrite = [...analysis.writes].find(t => !(t.startsWith('local_') || t.startsWith('sqlite_')))
    if (badWrite) {
      return denied(`Write operations are only allowed on local_* tables ("${badWrite}").`)
    }

    if (tableName?.startsWith('local_')) {
      // SQLite table names are case-insensitive, so the protection is too.
      const protections = Object.entries(workspace.getAgentConfig?.().security?.table_protections ?? {})
        .filter(([name]) => name.toLowerCase() === tableName).map(([, level]) => level)
      // The sanitizer drops comments, so words can be adjacent.
      const structure = sanitized.replace(/"[^"]*"|`[^`]*`|\[[^\]]*\]/g, '""')
      if (protections.includes('append_only')
        && (/^insert\s+or\s+replace\b/.test(structure) || /on\s*conflict[\s\S]*do\s*update/.test(structure))) {
        return denied(`Cannot replace or update rows in "${tableName}": table is append-only.`)
      }
      if (protections.includes('append_only') && (verb === 'DELETE' || verb === 'UPDATE' || verb === 'DROP')) {
        const action = verb === 'DROP' ? 'drop' : verb.toLowerCase()
        return denied(`Cannot ${action} "${tableName}": table is append-only.`)
      }
      if (protections.includes('authorized') && !isAuthorized && verb !== 'CREATE') {
        return denied(`Cannot write to "${tableName}": requires authorized code.`)
      }
    }
    return { analysis }
  }

  toProviderFormat(): ToolProviderFormat {
    return {
      name: this.name,
      description: this.description,
      input_schema: zodToJsonSchema(this.inputSchema) as Record<string, unknown>
    }
  }
}

function untilAborted(work: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return work
  return new Promise((resolve, reject) => {
    const stop = (): void => reject('the statement was stopped')
    if (signal.aborted) return stop()
    signal.addEventListener('abort', stop, { once: true })
    void work.then(() => {
      signal.removeEventListener('abort', stop)
      resolve()
    })
  })
}
