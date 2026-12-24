import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { expect } from 'vitest'
import { IPC } from '../../../src/shared/constants/ipc-channels'
import type { Scenario, ScenarioContext } from './scenario'
import { shownSecrets } from './secrets'
import { verifySignatures } from './signatures'
import { isCoalescedHint, type RunRecord } from './run-record'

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
    // Its text is compared with the stored one (storedRowProblems).
    case 'tool_call_result': return `result ${p.name}${(p.result as { isError?: boolean } | undefined)?.isError ? ' error' : ''}`
    case 'tool_approval_request': return `approval asked ${p.name}`
    // `settled`: the runtime closed its own request (an authorization page that was signed in to).
    case 'tool_approval_resolved': return `approval ${p.settled ? 'settled' : p.approved ? 'given' : 'refused'}`
    case 'file_updated': return `file ${p.path} ${JSON.stringify(p.content)}`
    case 'document_updated': return `document ${JSON.stringify(p.content)}`
    case 'turn_complete': return `${p.interrupted === true ? 'interrupted' : 'turn'} ${JSON.stringify(textOf(p.content))}`
    case 'error': return `error ${JSON.stringify(p)}`
    case 'agent_started': return `started ${p.state}${Object.entries(p.loopStates ?? {}).map(([loop, state]) => `, ${loop} ${state}`).join('')}`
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

/**
 * Tool results as the open agent's window got them against the stored chat:
 * each has the stored text, and the `loop_seq` after it names its stored row
 * (the chat's Rewind and Fork go by that number).
 */
function toolResultProblems(run: RunRecord): string[] {
  type Result = { id: string; result?: { content?: unknown; isError?: boolean } }
  type Block = { type: string; tool_use_id?: string; content?: unknown; is_error?: boolean }
  const stored = new Map<string, { seq: number; block: Block }>()
  for (const file of Object.keys(run.state.adf)) {
    if (!run.state.adf[file].tables.adf_loop) continue
    for (const row of rows<{ seq: number; content_json: string }>(run, agentName(file), 'adf_loop')) {
      for (const block of JSON.parse(row.content_json) as Block[]) if (block.type === 'tool_result') stored.set(block.tool_use_id!, { seq: row.seq, block })
    }
  }
  const out: string[] = []
  const events = pushed<Event>(run, IPC.AGENT_EVENT)
  events.forEach((event, i) => {
    if (event.type !== 'tool_call_result') return
    const { id, result } = event.payload as Result
    const row = stored.get(id)
    if (!row) return void out.push(`the tool result ${id} is not in the stored chat`)
    if (!textOf(result?.content)) out.push(`the tool result ${id} is empty`)
    if (JSON.stringify(result?.content) !== JSON.stringify(row.block.content) || !!result?.isError !== !!row.block.is_error) {
      out.push(`the tool result ${id} is ${JSON.stringify(result)?.slice(0, 200)}, stored as ${JSON.stringify(row.block).slice(0, 200)}`)
    }
    const seqs = events.slice(i).filter((e) => e.type === 'loop_seq' && (e.payload?.toolUseIds as string[]).includes(id)).map((e) => e.payload!.seq)
    if (seqs.length !== 1 || seqs[0] !== row.seq) out.push(`the tool result ${id} is row ${row.seq}, its loop_seq says ${JSON.stringify(seqs)}`)
  })
  return out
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
 * - no event or other push reaches the window twice (but the scenario's
 *   `repeats`), and each loop's messages keep their order;
 * - a tool result shows the stored text and gets its stored row's number;
 * - Studio's own config save is not pushed back to it;
 * - only the scenario's `held` agents are still held at the end;
 * - every attestation, pushed, answered or stored, is signed by its issuer;
 * - with one runtime no push carries a runtime tag;
 * - what every flow does differently on a remote daemon: the log item of the
 *   Help menu, the recent files, Studio's client record;
 * - no private key is shown, and by a remote daemon no stored secret at all.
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
    if (push.channel !== IPC.AGENT_EVENT && push.channel !== IPC.BACKGROUND_AGENT_EVENT_BATCH) {
      // An equal hint only makes the renderer read again.
      if (isCoalescedHint(push.channel) || scenario.repeats?.includes(push.channel)) continue
      const key = `${push.channel} ${text}`
      if (seen.has(key)) problems.push(`push ${push.seq} repeats ${key.slice(0, 200)}`)
      seen.add(key)
      continue
    }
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
  problems.push(...toolResultProblems(run))
  const saves = run.steps.flatMap((s) => (s.kind === 'invoke' && s.channel === IPC.DOC_SET_AGENT_CONFIG ? [(s.result as { revision?: number }).revision] : []))
  for (const push of pushed<{ revision?: number }>(run, IPC.DOC_AGENT_CONFIG_CHANGED)) {
    if (saves.includes(push.revision)) problems.push(`Studio's own config save ${push.revision} was pushed back to it`)
  }
  const received = JSON.stringify([run.steps.map((s) => (s.kind === 'invoke' ? s.result : s.kind === 'invoke-error' ? s.error : null)), run.pushes])
  problems.push(...shownSecrets(received, run.secrets, run.steps, ctx.remote).map((secret) => `Studio was sent the secret ${secret}`))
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
  const held = Object.values(run.state.leases).map((lease) => (lease as { path?: string }).path).filter((path) => path?.endsWith('.adf')).map(agentName)
  expect(held.sort(), 'agents still held at the end').toEqual(scenario.held ?? [])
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
  } else {
    expect(osRecents).toEqual(expect.arrayContaining(opened))
    expect(settings.recentFiles ?? []).toEqual(expect.arrayContaining(left))
    expect(settings.remoteRecentFiles ?? []).toEqual([])
  }
}
