import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { expect } from 'vitest'
import { IPC } from '../../../src/shared/constants/ipc-channels'
import type { RunRecord } from './run-record'
import type { Scenario, ScenarioContext } from './scenario'
import { verifySignatures } from './signatures'
import { APP_API_KEY } from './fixtures'

/**
 * Short forms of a run for assertions, and the checks every scenario gets
 * (expectCleanRun).
 */

type Event = { type?: string; loop?: string; timestamp?: unknown; payload?: Record<string, unknown> }
type MenuItem = { label?: string; enabled?: boolean; submenu?: MenuItem[] }

const agentName = (filePath: unknown) => basename(String(filePath).replace(/\\/g, '/'), '.adf')
const textOf = (content: unknown): string => Array.isArray(content)
  ? content.map((part) => String((part as { text?: unknown })?.text ?? '')).join('')
  : String(content ?? '')

/** One event as a line; null for a type the lists leave out, so a new event type breaks no scenario. */
function line(event: Event): string | null {
  const p = event.payload ?? {}
  switch (event.type) {
    case 'state_changed': return `state ${p.state}`
    case 'context_injected': return `context ${p.category}`
    case 'trigger_message': return 'trigger'
    case 'response_metadata': return p.estimated === true ? 'usage estimate' : 'usage'
    case 'tool_call_start': return `call ${p.name}`
    case 'tool_call_result': return `result ${p.name}${(p.result as { isError?: boolean } | undefined)?.isError ? ' error' : ''}`
    case 'tool_approval_request': return `approval asked ${p.name}`
    // `settled`: the runtime closed its own request (an authorization page that was signed in to).
    case 'tool_approval_resolved': return `approval ${p.settled ? 'settled' : p.approved ? 'given' : 'refused'}`
    case 'file_updated': return `file ${p.path}`
    case 'document_updated': return 'document'
    case 'turn_complete': return `${p.interrupted === true ? 'interrupted' : 'turn'} ${JSON.stringify(textOf(p.content))}`
    case 'error': return `error ${JSON.stringify(p)}`
    case 'agent_started': return `started ${p.state}`
    case 'agent_state_changed': return `state ${p.state}`
    case 'agent_loop_state_changed': return `${p.loop}: state ${p.state}`
    case 'agent_loops_changed': return `busy loops ${p.activeLoops}`
    case 'agent_stopping': return 'stopping'
    case 'agent_stopped': return 'stopped'
    default: return null
  }
}

/** The open agent's events (AGENT_EVENT) in order, an inner loop's prefixed with its name; streamed text joined per reply. */
export function agentEvents(run: RunRecord): string[] {
  const out: string[] = []
  const text: { loop?: string; deltas: string } = { deltas: '' }
  const flush = () => {
    if (text.deltas) out.push(`${text.loop ? `${text.loop}: ` : ''}text ${JSON.stringify(text.deltas)}`)
    text.deltas = ''
  }
  for (const event of pushed<Event>(run, IPC.AGENT_EVENT)) {
    if (event.type === 'text_delta_batch') {
      if (text.loop !== event.loop) flush()
      text.loop = event.loop
      text.deltas += (event.payload!.deltas as string[]).join('')
      continue
    }
    const l = line(event)
    if (l === null) continue
    flush()
    out.push(event.loop ? `${event.loop}: ${l}` : l)
  }
  flush()
  return out
}

/** The events of agents in the background, in order: `agent-2 state idle`. */
export function backgroundEvents(run: RunRecord): string[] {
  return pushed<Event[]>(run, IPC.BACKGROUND_AGENT_EVENT_BATCH).flat().flatMap((event) => {
    const l = line(event)
    return l === null ? [] : [`${agentName(event.payload?.filePath)} ${l}`]
  })
}

/** The payloads of every push on a channel, in order. */
export function pushed<T = unknown>(run: RunRecord, channel: string): T[] {
  return run.pushes.filter((p) => p.channel === channel).map((p) => p.args[0] as T)
}

/** Per call on `channel`: whether a matching push on `pushChannel` came while it ran. */
export function pushedDuring(run: RunRecord, channel: string, pushChannel: string, match: (payload: unknown) => boolean = () => true): boolean[] {
  return run.steps.flatMap((s) => (s.kind === 'invoke' && s.channel === channel
    ? [run.pushes.some((p) => p.seq > s.pushes.before && p.seq <= s.pushes.after && p.channel === pushChannel && match(p.args[0]))]
    : []))
}

/** The rows of one table of a fixture agent as stored at the end. */
export function rows<T = Record<string, unknown>>(run: RunRecord, file: string, table: string): T[] {
  const dump = run.state.adf[`agents/${file}.adf`]
  if (!dump || dump.missing) throw new Error(`no ${file}.adf at the end of ${run.scenario}`)
  return dump.tables[table].rows as T[]
}

/** The agent's chat as stored, every loop in write order: `user "text"`, `user [context category]`, `assistant call <tool>`, `user result`. */
export function storedChat(run: RunRecord, file: string): string[] {
  return rows<{ role: string; content_json: string; loop: string }>(run, file, 'adf_loop').map((row) => {
    const blocks = JSON.parse(row.content_json) as Array<{ type: string; text?: string; name?: string }>
    const parts = blocks.map((b) => {
      if (b.type === 'tool_use') return `call ${b.name}`
      if (b.type !== 'text') return b.type.replace('tool_', '')
      const context = /^\[Context: ([a-z_]+)\]/.exec(b.text!)
      return context ? `[${context[1]}]` : JSON.stringify(b.text)
    })
    return `${row.loop === 'main' ? '' : `${row.loop}: `}${row.role} ${parts.join(' + ')}`
  })
}

/** The agent's stored workspace files: path to content hash (hashOf). */
export function storedFiles(run: RunRecord, file: string): Record<string, string> {
  return Object.fromEntries(rows<{ path: string; content: string }>(run, file, 'adf_files').map((row) => [row.path, row.content]))
}

/** The form in which state-dump.ts shows binary cells. */
export function hashOf(content: string | Buffer): string {
  const bytes = Buffer.from(content as string)
  return `<bytes len=${bytes.length} sha256=${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}>`
}

export function storedConfig(run: RunRecord, file: string): Record<string, unknown> {
  return JSON.parse(rows<{ config_json: string }>(run, file, 'adf_config')[0].config_json) as Record<string, unknown>
}

/** The purposes in an agent's keystore and how each value is sealed. */
export function storedKeys(run: RunRecord, file: string): Record<string, string> {
  return Object.fromEntries(rows<{ purpose: string; encryption_algo: string }>(run, file, 'adf_identity').map((row) => [row.purpose, row.encryption_algo]))
}

export function appSettings(run: RunRecord): Record<string, unknown> {
  return run.state.userDataJson['adf-settings.json'] as Record<string, unknown>
}

/** The calls into native UI the owner notices. */
export function shown(run: RunRecord): string[] {
  return run.local.map((c) => c.api).filter((api) => /^(dialog|shell|Notification\.show)/.test(api))
}

export function helpMenu(run: RunRecord): MenuItem[] {
  const menu = run.local.filter((c) => c.api === 'Menu.setApplicationMenu').at(-1)?.args[0] as Array<MenuItem & { role?: string }>
  return menu.find((m) => m.label === 'Help' || m.role === 'help')!.submenu!
}

/** A call answered with a refusal or an error instead of what was asked. */
function refusalOf(result: unknown): string | null {
  if (!result || typeof result !== 'object') return null
  const r = result as { success?: unknown; error?: unknown; conflict?: unknown }
  if (r.success !== false && !r.error && !r.conflict) return null
  return JSON.stringify(r).slice(0, 300)
}

/**
 * What every scenario run must hold, whatever it is about:
 *
 * - a call is refused only where the scenario says so (`ctx.refused`), and
 *   then it is;
 * - no `error` event, and no warning or error in an agent's log but the
 *   scenario's `warnings`;
 * - no dialog, notification or browser page but the scenario's `shows`;
 * - no event reaches the window twice, and each loop's messages keep their order;
 * - every attestation, pushed, answered or stored, is signed by its issuer;
 * - with one runtime no push carries a runtime tag;
 * - what every flow does differently on a remote daemon: the log item of the
 *   Help menu, the recent files, Studio's client record, no stored key in an answer.
 */
export function expectCleanRun(scenario: Scenario, run: RunRecord, ctx: ScenarioContext): void {
  const problems: string[] = []
  run.steps.forEach((step, i) => {
    if (step.kind !== 'invoke') return
    const refusal = refusalOf(step.result)
    if (refusal && !step.refusal) problems.push(`step ${i + 1} ${step.channel} was refused: ${refusal}`)
    if (!refusal && step.refusal) problems.push(`step ${i + 1} ${step.channel} was not refused: ${JSON.stringify(step.result)?.slice(0, 300)}`)
  })

  const seen = new Set<string>()
  const lastSeq = new Map<string, number>()
  for (const push of run.pushes) {
    const text = JSON.stringify(push.args)
    if (text.includes('"$runtime"') || text.includes('"runtimeId"')) problems.push(`push ${push.seq} ${push.channel} carries a runtime tag`)
    if (push.channel !== IPC.AGENT_EVENT && push.channel !== IPC.BACKGROUND_AGENT_EVENT_BATCH) continue
    for (const event of [push.args[0]].flat() as Event[]) {
      if (event.type === 'error') problems.push(`push ${push.seq} is an error event: ${JSON.stringify(event).slice(0, 300)}`)
      // The runtime stamps each event, so an equal one is the same event sent again.
      const key = JSON.stringify(event)
      if (seen.has(key)) problems.push(`push ${push.seq} repeats an event: ${key.slice(0, 200)}`)
      seen.add(key)
      const seq = event.payload?.seq
      if (typeof seq !== 'number') continue
      const loop = `${agentName(event.payload?.filePath ?? 'open')}/${event.loop ?? 'main'}`
      if (seq <= (lastSeq.get(loop) ?? 0)) problems.push(`push ${push.seq} ${event.type} has seq ${seq} after ${lastSeq.get(loop)} in ${loop}`)
      lastSeq.set(loop, seq)
    }
  }
  for (const [signature, valid] of verifySignatures(run)) if (!valid) problems.push(`an attestation is not signed by its issuer: ${signature}`)
  for (const file of run.state.tree) if (/\.(bak|tmp)$|-journal$/.test(file)) problems.push(`left on disk: ${file}`)
  expect(problems, scenario.name).toEqual([])

  const warnings = Object.keys(run.state.adf).filter((file) => run.state.adf[file].tables.adf_logs).flatMap((file) =>
    rows<{ level: string; event: string | null }>(run, agentName(file), 'adf_logs')
      .filter((row) => row.level === 'warn' || row.level === 'error').map((row) => `${agentName(file)} ${row.event}`))
  expect(warnings, 'warnings and errors in the agents\' logs').toEqual(scenario.warnings ?? [])
  expect(shown(run), 'dialogs, notifications and pages shown').toEqual(scenario.shows?.(ctx.remote) ?? [])

  // The daemon's log is on the other computer.
  expect(helpMenu(run).find((item) => item.label === 'Open Daemon Log')).toMatchObject({ enabled: !ctx.remote })
  const client = Object.entries(run.state.leases).find(([file]) => file.startsWith('clients/'))?.[1]
  expect(client).toMatchObject({ kind: 'studio-client', mode: ctx.remote ? 'remote' : 'local', ...(ctx.remote ? { controlUrl: `http://${ctx.remoteAddress}` } : {}) })

  // Paths of another computer never go into this one's recent documents.
  const opened = run.steps.flatMap((s) => (s.kind === 'invoke' && s.channel === IPC.FILE_OPEN && !refusalOf(s.result) ? [(s.args[0] as { filePath: string }).filePath] : []))
  const left = opened.filter((path) => run.state.tree.includes(`f agents/${agentName(path)}.adf`))
  const settings = run.state.userDataJson['studio-client-settings.json'] as { recentFiles?: string[]; remoteRecentFiles?: string[] }
  const osRecents = run.local.filter((c) => c.api === 'app.addRecentDocument').map((c) => String(c.args[0]))
  if (ctx.remote) {
    expect(osRecents).toEqual([])
    expect(settings.recentFiles ?? []).toEqual([])
    expect(settings.remoteRecentFiles ?? []).toEqual(expect.arrayContaining(left))
    const received = JSON.stringify([run.steps.map((s) => ('result' in s ? s.result : null)), run.pushes])
    expect(received.includes(APP_API_KEY), 'a remote daemon sent the app\'s provider key').toBe(false)
  } else {
    expect(osRecents).toEqual(expect.arrayContaining(opened))
    expect(settings.recentFiles ?? []).toEqual(expect.arrayContaining(left))
    expect(settings.remoteRecentFiles ?? []).toEqual([])
  }
}
