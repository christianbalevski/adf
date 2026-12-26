/**
 * What the owner has to read before a pending call may run. Every surface that
 * shows or approves one uses `approvalView`. A surface may approve directly
 * only when it shows every row and `cut` is false. Otherwise it leads to a
 * view that shows all rows, and approves there after the last one was on
 * screen, if `complete`.
 */
import type { McpAccessRow } from '../types/mcp-access.types'
import { withoutSecretEnv, type HostBindingDetail } from './host-stream-bindings'
import { writeOut } from './review-text'

/** In the reason of a server that is off by a revoke (services/mcp-access.ts). */
export const REVOKED_BY_OWNER = 'your principal revoked it'

/** The status `needs_approval` for the owner: a server they revoked waits for nothing. */
export function needsApprovalLabel(reason: string | undefined): string {
  return reason?.includes(REVOKED_BY_OWNER) ? 'Rejected' : 'Waiting for approval'
}

export interface ApprovalQuestion {
  /** Why the call waits. Undefined when the daemon does not say. */
  reason?: string
  /** What the owner is asked, for showing in full. */
  text?: string
}

/**
 * The question of an approval, from a stored row (an object or its JSON) or a
 * live event. A restricted call keeps the text in `description`, a protection
 * override in `protection.description`.
 */
export function approvalQuestion(meta: unknown): ApprovalQuestion {
  if (typeof meta === 'string') try { meta = JSON.parse(meta) } catch { return {} }
  if (!meta || typeof meta !== 'object') return {}
  const { reason, description, protection } = meta as {
    reason?: unknown; description?: unknown
    protection?: { kind?: unknown; target?: unknown; level?: unknown; description?: unknown } | null
  }
  const text = [description, protection?.description].find((t): t is string => typeof t === 'string' && t !== '')
    ?? (protection?.target ? `${String(protection.kind ?? '')} ${String(protection.target)} (${String(protection.level ?? '')})`.trim() : undefined)
  return { ...(typeof reason === 'string' ? { reason } : {}), ...(text ? { text } : {}) }
}

/**
 * The question as rows. Only the one about a program for the owner's computer
 * has several: the daemon writes its lines, with the agent's text quoted
 * (describeHostBinding), so a line break in it is never the agent's.
 */
function questionRows(meta: unknown, text: string): ApprovalRow[] {
  if (typeof meta === 'string') try { meta = JSON.parse(meta) } catch { /* no protection */ }
  const kind = (meta as { protection?: { kind?: unknown } | null } | null | undefined)?.protection?.kind
  return (kind === 'host_process' ? text.split('\n') : [text]).map((part, i) => ({ indent: i === 0 ? 0 : 2, text: line(part) }))
}

/** The text of `approvalQuestion` alone, on one line, for a title. */
export function approvalText(meta: unknown): string | undefined {
  const { text } = approvalQuestion(meta)
  return text === undefined ? undefined : questionRows(meta, text).map((row) => row.text).join(' · ')
}

/** One line of the text. `indent` is in characters. */
export interface ApprovalRow { indent: number; text: string }

export interface ApprovalView {
  reason?: string
  /** The question, the tool, then the arguments: the command first. */
  rows: ApprovalRow[]
  /** Something was shortened or left out, here or by the daemon. */
  cut: boolean
  /** The arguments are all in `rows`. The question can still be shortened: it repeats them. */
  complete: boolean
  /** Why the call cannot be shown in full. Set when `complete` is false. */
  missing?: string
}

const FIRST = ['command', 'code', 'script']

/** Text from the call on one line: a line break is written out. */
const line = (text: string): string => writeOut(text.replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/\t/g, '  '))

/** One argument. Only a row without indent can start one, so a value cannot pass for another argument. */
function argumentRows(key: string, value: unknown): ApprovalRow[] {
  const name = /^[\w.-]+$/.test(key) ? key : line(JSON.stringify(key))
  const lines = (text: string) => text.split('\n').map((part) => ({ indent: 2, text: line(part) }))
  if (typeof value === 'string') {
    return value.includes('\n') ? [{ indent: 0, text: `${name}:` }, ...lines(value)] : [{ indent: 0, text: `${name}: ${line(value)}` }]
  }
  const short = JSON.stringify(value)
  return short.length <= 200 ? [{ indent: 0, text: `${name}: ${line(short)}` }] : [{ indent: 0, text: `${name}:` }, ...lines(JSON.stringify(value, null, 2))]
}

/** The arguments of a call as a surface has them, or why it does not have all. */
function readArguments(args: unknown): { args: unknown } | { missing: string; args?: unknown } {
  const none = { missing: 'The arguments of this call are not here.' }
  const part = 'Only a part of the arguments is here.'
  if (args === undefined || args === null || args === '') return none
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { return /^\s*[[{]/.test(args as string) ? { missing: part, args } : { args } }
  }
  if (args && typeof args === 'object' && (args as { _truncated?: unknown })._truncated === true) return { missing: part, args }
  return { args }
}

/**
 * The complete text of a pending call.
 * `args` is the input or its JSON. `missing` says why the surface does not have all of it.
 * Of a stream_bind, environment values that look like a secret are replaced by their length.
 */
export function approvalView({ tool, args: raw, meta, missing: known }: { tool: string; args: unknown; meta: unknown; missing?: string }): ApprovalView {
  const { reason, text } = approvalQuestion(meta)
  const read = readArguments(raw)
  const missing = known ?? ('missing' in read ? read.missing : undefined)
  const question = text
    ?? (reason === 'restricted' ? 'This tool is restricted: it needs your approval.'
      : reason === 'protection' ? 'This call changes something protected. The daemon does not say what.'
        : 'The daemon does not say why this call waits.')
  // A part of a stream_bind is not shown: a secret in it cannot be found.
  const args = tool !== 'stream_bind' ? read.args : 'missing' in read ? undefined : withoutSecretEnv(read.args)
  const entries = args && typeof args === 'object' && !Array.isArray(args) ? Object.entries(args).filter(([, value]) => value !== undefined) : null
  const place = (key: string) => key === '_reason' ? FIRST.length + 1 : FIRST.includes(key) ? FIRST.indexOf(key) : FIRST.length
  const rows = [
    ...questionRows(meta, question),
    { indent: 0, text: `Tool: ${line(tool)}` },
    ...(entries
      ? entries.sort(([a], [b]) => place(a) - place(b)).flatMap(([key, value]) => argumentRows(key, value))
      : args === undefined ? [] : argumentRows('input', args)),
    ...(entries?.length === 0 && !missing ? [{ indent: 0, text: 'No arguments.' }] : []),
    ...(missing ? [{ indent: 0, text: missing }] : []),
  ]
  // The daemon puts this sign where it shortened a text. So did older ones.
  return { ...(reason ? { reason } : {}), rows, cut: missing !== undefined || question.includes('…'), complete: missing === undefined, ...(missing ? { missing } : {}) }
}

/** The complete text of a declared host binding, for its switch: the same rule as for a call. Its details are never shortened. */
export function hostBindingView(details: HostBindingDetail[]): ApprovalView {
  return { rows: details.map(({ label, value }) => ({ indent: 0, text: line(`${label}: ${value}`) })), cut: false, complete: true }
}

/** Never less than what a terminal uses: only characters below U+1100 are surely one cell wide. */
const cells = (char: string): number => char.codePointAt(0)! < 0x1100 ? 1 : 2

/** The rows on lines of at most `width` cells. The rest of a row is indented more than its start. */
export function wrapRows(rows: ApprovalRow[], width: number): string[] {
  const out: string[] = []
  for (const row of rows) {
    let start = ' '.repeat(row.indent)
    let current = start
    let used = row.indent
    let space = -1
    for (const char of row.text) {
      if (used + cells(char) > width) {
        // At a space near the end, else inside the word.
        const at = space > start.length && current.length - space < width / 3 ? space : current.length
        out.push(current.slice(0, at))
        start = ' '.repeat(row.indent + 2)
        current = start + current.slice(at)
        used = [...current].reduce((sum, c) => sum + cells(c), 0)
        space = -1
      }
      current += char
      used += cells(char)
      if (char === ' ') space = current.length
    }
    out.push(current)
  }
  return out
}

/** Lines of a text on lines of at most `width` cells. Each keeps its indent, and its rest is indented more. */
export function wrapText(text: string, width: number): string[] {
  return wrapRows(text.split('\n').map((part) => ({ indent: part.search(/[^ ]|$/), text: part.trimStart() })), width)
}

/** Whether a surface of this size shows the whole text, so that it may approve directly. */
export function approvalFits(view: ApprovalView, width: number, lines: number): boolean {
  return !view.cut && wrapRows(view.rows, width).length <= lines
}

/** Why an MCP server that was allowed waits again (state `changed`), after a colon. */
export const ACCESS_CHANGED = 'what the agent supplies, or what the server holds of yours, is not what you allowed. If it still runs, it stops at its next start'

/** An agent's use of an MCP server of the settings that waits for the owner's answer. A revoked one has it. */
export function accessWaits({ state }: Pick<McpAccessRow, 'state'>): boolean {
  return state === 'off' || state === 'changed'
}
