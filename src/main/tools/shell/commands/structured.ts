/**
 * Structured data commands: jq, sqlite3
 */

import type { CommandHandler, CommandContext, CommandResult } from './types'
import { ok, err } from './types'
import { runJq } from './jq-wasm-adapter'

/** Map boolean ctx.flags to jq CLI flags (jq itself is real, so pass the
 *  standard flags through rather than silently ignoring them). */
const JQ_PASSTHROUGH_FLAGS: Array<[key: string, cliFlag: string]> = [
  ['r', '-r'], ['s', '-s'], ['c', '-c'], ['n', '-n'], ['e', '-e'], ['j', '-j'],
  ['R', '-R'], ['S', '-S'], ['a', '-a'],
  ['slurp', '-s'], ['raw-input', '-R'], ['raw-output', '-r'],
  ['sort-keys', '-S'], ['compact-output', '-c'], ['null-input', '-n'],
  ['tab', '--tab'], ['ascii-output', '-a'],
]

const jqHandler: CommandHandler = {
  name: 'jq',
  summary: 'JSON processor',
  helpText: [
    'jq \'<expr>\'          Process JSON with jq expression',
    '',
    'Full jq 1.8.2 (real jq via WebAssembly): def, foreach, label/break,',
    'multi-document input, @base64/@uri/@sh, and everything else jq supports.',
    '',
    'Options (standard jq flags pass through):',
    '  -r raw output   -R raw input   -s slurp   -S sort keys',
    '  -c compact      -n null input  -e exit status  -j join  -a ascii',
    '  --tab           long forms: --raw-input/--raw-output/--sort-keys/…',
  ].join('\n'),
  category: 'data',
  resolvedTools: [],

  async execute(ctx: CommandContext): Promise<CommandResult> {
    // The shell's long-flag parser consumes the next positional as the flag
    // value, so `jq --slurp '.x'` puts the expression in ctx.flags.slurp
    // (same recovery trick as sqlite3's --exec below).
    let expression = ctx.args[0]
    for (const key of ['slurp', 'tab']) {
      if (expression === undefined && typeof ctx.flags[key] === 'string') {
        expression = ctx.flags[key] as string
      }
    }
    if (expression === undefined) return err('jq: missing expression')

    // File arguments aren't supported (input comes from stdin). Fail loud
    // rather than silently ignore the file. Everything after the expression is
    // a positional (the parser already split flags into ctx.flags), so any
    // extra positional is a file arg — including one named like a flag letter.
    const extraPositionals = ctx.args.slice(1)
    if (extraPositionals.length > 0) {
      return err(`jq: file arguments not supported (${extraPositionals.join(', ')}) — pipe the file instead: \`cat ${extraPositionals[0]} | jq '${expression}'\``)
    }

    const flags = JQ_PASSTHROUGH_FLAGS
      .filter(([key]) => !!ctx.flags[key])
      .map(([, cliFlag]) => cliFlag)
    const dedupedFlags = [...new Set(flags)]

    const nullInput = dedupedFlags.includes('-n')
    const text = ctx.stdin || ''
    if (!text && !nullInput) return err('jq: no input')

    // jq runs in a worker thread (see jq-wasm-adapter): the filter is
    // synchronous CPU work inside the wasm, so on the main thread neither the
    // shell timeout nor a cancel could preempt it. Both are forwarded here and
    // enforced by terminating the worker.
    const { stdout, stderr, exitCode } = await runJq(text, expression, dedupedFlags, {
      timeoutMs: ctx.config.limits?.execution_timeout_ms,
      signal: ctx.signal,
    })
    // Real jq can emit output AND a nonzero exit (e.g. `-e` yielding false/null
    // → exit 1). Preserve stdout instead of discarding it as the old code did.
    if (exitCode !== 0) {
      return {
        exit_code: exitCode,
        stdout,
        stderr: stderr.trim() || `jq: exit ${exitCode}`,
      }
    }
    // Preserve exact bytes (real jq terminates output with a newline).
    return ok(stdout)
  }
}

/** Check if SQL statement is a read query. PRAGMA is NOT a read here — it can
 *  write and neither db tool supports it, so classifying it as a read would
 *  route it to db_query and yield a misleading error. */
function isReadQuery(sql: string): boolean {
  const first = sql.trimStart().split(/\s/)[0].toUpperCase()
  return ['SELECT', 'WITH', 'EXPLAIN'].includes(first)
}

/** Check if an arg looks like a database path rather than SQL */
function isDbPath(arg: string): boolean {
  // Common SQLite path patterns: file.adf, file.db, file.sqlite, :memory:
  return /\.(adf|db|sqlite)$/i.test(arg) || /^:.*:$/.test(arg)
}

/** Split multi-statement SQL on semicolons, respecting string literals */
function splitStatements(sql: string): string[] {
  const stmts: string[] = []
  let current = ''
  let inString = false
  let quote = ''
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]
    if (inString) {
      current += ch
      if (ch === quote) {
        // Check for escaped quote (double-quote in SQL: '')
        if (i + 1 < sql.length && sql[i + 1] === quote) {
          current += sql[i + 1]
          i++
        } else {
          inString = false
        }
      }
    } else if (ch === "'" || ch === '"') {
      inString = true
      quote = ch
      current += ch
    } else if (ch === ';') {
      const trimmed = current.trim()
      if (trimmed) stmts.push(trimmed)
      current = ''
    } else {
      current += ch
    }
  }
  const trimmed = current.trim()
  if (trimmed) stmts.push(trimmed)
  return stmts
}

/** Try to parse JSON rows from db_query output, returns null if not JSON array */
function parseRows(content: string): Record<string, unknown>[] | null {
  try {
    const parsed = JSON.parse(content)
    if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === 'object') return parsed
  } catch { /* not JSON */ }
  return null
}

/** Format db_query JSON output as CSV or aligned table */
function formatOutput(content: string, format: 'csv' | 'table'): string {
  const rows = parseRows(content)
  if (!rows) return content // not JSON rows, pass through as-is

  const cols = Object.keys(rows[0])
  if (format === 'csv') {
    const csvEscape = (v: unknown): string => {
      const s = v === null || v === undefined ? '' : String(v)
      return s.includes(',') || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g, '""')}"` : s
    }
    const lines = [cols.join(',')]
    for (const row of rows) {
      lines.push(cols.map(c => csvEscape(row[c])).join(','))
    }
    return lines.join('\n')
  }

  // Table format: aligned columns
  const widths = cols.map(c => c.length)
  const stringRows = rows.map(row =>
    cols.map((c, i) => {
      const s = row[c] === null || row[c] === undefined ? 'NULL' : String(row[c])
      widths[i] = Math.max(widths[i], s.length)
      return s
    })
  )
  const header = cols.map((c, i) => c.padEnd(widths[i])).join('  ')
  const sep = widths.map(w => '-'.repeat(w)).join('  ')
  const body = stringRows.map(r => r.map((s, i) => s.padEnd(widths[i])).join('  ')).join('\n')
  return `${header}\n${sep}\n${body}`
}

const sqlite3Handler: CommandHandler = {
  name: 'sqlite3',
  summary: 'Execute SQL queries',
  helpText: [
    'sqlite3 "<sql>"         Query the agent database',
    'sqlite3 --exec "<sql>"  Force write mode',
    "sqlite3 \"SELECT * FROM t WHERE k = ?\" --params '[\"v\"]'  Bind parameters",
    '',
    'Auto-detects SELECT/WITH/EXPLAIN as reads (db_query),',
    'INSERT/UPDATE/DELETE/CREATE/DROP as writes (db_execute).',
    'PRAGMA is not supported. Multiple statements separated by ; are supported.',
    'Database path arguments are ignored (always uses agent DB).',
    '',
    'Options:',
    '  --exec             Force execute mode (INSERT/UPDATE/DELETE)',
    "  --params '[...]'   JSON array of values to bind to ? placeholders",
    '  --csv              CSV output',
    '  --json             JSON output',
  ].join('\n'),
  category: 'data',
  resolvedTools: ['db_query', 'db_execute'],

  async execute(ctx: CommandContext): Promise<CommandResult> {
    // Collect SQL from all sources. The shell's flag parser makes --exec consume the
    // next arg as its value, so --exec "SQL" yields ctx.flags.exec = "SQL" (string).
    // Handle all combinations:
    //   sqlite3 "SQL"                  → args=["SQL"], flags.exec=undefined
    //   sqlite3 --exec "SQL"           → args=[], flags.exec="SQL"
    //   sqlite3 --exec "SQL1" "SQL2"   → args=["SQL2"], flags.exec="SQL1"
    //   echo "SQL" | sqlite3           → args=[], stdin="SQL"
    //   sqlite3 :memory: "SQL"         → args=[":memory:","SQL"], filter db path
    //   sqlite3 agent.adf "SQL"        → args=["agent.adf","SQL"], filter db path

    // The shell's flag parser treats all long flags as value-consuming, so
    // --exec/--json/--csv will each swallow the next positional arg as their value.
    // Detect this: if a flag is a string (not boolean true), it consumed SQL.
    const execFlag = ctx.flags.exec
    const jsonFlag = ctx.flags.json
    const csvFlag = ctx.flags.csv

    const forceExec = !!execFlag
    const format = csvFlag ? 'csv' : jsonFlag ? 'json' : 'table'

    // --params '[...]' → bound values for ? placeholders (both db tools accept
    // an optional params array). Fail loud on malformed JSON rather than
    // silently ignoring it.
    let params: unknown[] | undefined
    if (ctx.flags.params !== undefined) {
      const raw = ctx.flags.params
      try {
        const parsed = JSON.parse(typeof raw === 'string' ? raw : '[]')
        if (!Array.isArray(parsed)) return err('sqlite3: --params must be a JSON array, e.g. --params \'["a", 1]\'')
        params = parsed
      } catch {
        return err(`sqlite3: invalid --params JSON: ${String(raw)}`)
      }
    }

    // Gather SQL fragments from all sources
    const sqlParts: string[] = []

    // Recover SQL consumed by boolean flags
    for (const flag of [execFlag, jsonFlag, csvFlag]) {
      if (typeof flag === 'string') sqlParts.push(flag)
    }

    // Positional args (skip database path args)
    for (const a of ctx.args) {
      if (!isDbPath(a)) sqlParts.push(a)
    }

    // Stdin fallback
    if (sqlParts.length === 0 && ctx.stdin) {
      sqlParts.push(ctx.stdin.trim())
    }

    const rawSql = sqlParts.join('; ')
    if (!rawSql) return err('sqlite3: missing SQL query')

    // Split multi-statement SQL
    const statements = splitStatements(rawSql)
    if (statements.length === 0) return err('sqlite3: empty SQL')

    const outputs: string[] = []
    for (const sql of statements) {
      const isRead = !forceExec && isReadQuery(sql)
      const toolName = isRead ? 'db_query' : 'db_execute'

      const toolInput: Record<string, unknown> = { sql }
      if (params !== undefined) toolInput.params = params
      // The signal carries the shell's timeout too: it stops a running query.
      const result = await ctx.toolRegistry.executeTool(toolName, toolInput, ctx.workspace, { signal: ctx.signal })
      if (result.isError) {
        const msg = result.content
        if (msg.includes('restricted') || msg.includes('not allowed')) {
          return err(`sqlite3: ${msg}\nNote: Only adf_* tables are accessible. Use "sqlite3 'SELECT name FROM sqlite_master WHERE type=\\'table\\''" to list tables.`)
        }
        return err(`sqlite3: ${msg}`)
      }
      if (result.content) outputs.push(result.content)
    }

    // db_query always returns JSON. Reformat for --csv / --table output.
    const combined = outputs.join('\n')
    if (format === 'json' || !combined) return ok(combined)
    return ok(formatOutput(combined, format))
  }
}

export const structuredHandlers: CommandHandler[] = [jqHandler, sqlite3Handler]
