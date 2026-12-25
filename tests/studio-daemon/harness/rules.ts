import { userInfo } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { IPC } from '../../../src/shared/constants/ipc-channels'
import type { TestEnv } from './env'
import type { RunRecord, StepRecord } from './run-record'
import type { Scenario } from './scenario'
import { codeReadable, type Stored } from './saves'
import { agentFiles, agentName, findSecrets, writtenFiles, type Secrets } from './secrets'
import { dumpAdf } from './state-dump'

/**
 * General rules for every run of every backend (scenario.ts calls them), so
 * that a scenario asserts only what it is about:
 *
 * A. no secret in an answer, a push, a native call, a log, a model request,
 *    an agent's tables or a file, but where the scenario `reveals` it;
 * B. a save changes only what was sent (saves.ts), and only the values the
 *    owner allowed are readable by an agent's code;
 * C. what the model asked is what Studio shows and the agent stores, and a
 *    name, handle or id belongs to the agent it is shown for;
 * D. nothing from another computer's daemon names a folder of this one, and
 *    none of its folders reaches this computer's own files and native calls.
 */

type Event = { type?: string; loop?: string; payload?: Record<string, unknown> }
type Block = { type: string; id?: string; name?: string; input?: unknown; text?: string; tool_use_id?: string; content?: unknown; is_error?: boolean }
type Tag = { $runtime?: string } | undefined

const plain = (content: unknown): string => (Array.isArray(content) ? content.map((part) => String((part as Block)?.text ?? '')).join('') : String(content ?? ''))
const short = (value: unknown) => String(JSON.stringify(value)).slice(0, 200)
/** Arguments without the runtime tag of a call to, or a push from, another runtime. */
const untagged = (args: unknown[]) => ((args[0] as Tag)?.$runtime ? { remote: true, args: args.slice(1) } : { remote: false, args })
const answer = (step: StepRecord) => (step.kind === 'invoke' ? step.result : step.kind === 'invoke-error' ? step.error : undefined)

export interface RuleInput {
  env: TestEnv
  scenario: Scenario
  run: RunRecord
  /** Studio is on a daemon of another computer (one runtime). */
  remote: boolean
  secrets: Secrets
  log: string
  /** The requests that reached a remote daemon. */
  sent: readonly unknown[]
  /** The stored state after the fixtures were written, around each save, and at the end. */
  stored: Stored[]
  disk: ReturnType<typeof readDisk>
}

/** The agents' tables and the run's other files; read before the shutdown, which deletes the daemon's folder. */
export const readDisk = (env: TestEnv) => ({ tables: new Map(agentFiles(env).map((file) => [file, dumpAdf(file).tables])), files: writtenFiles(env) })

export function ruleProblems(input: RuleInput): string[] {
  return [...secretProblems(input), ...codeAccessProblems(input), ...contentProblems(input), ...pathProblems(input)]
}

function secretProblems({ scenario, run, remote, secrets, log, disk }: RuleInput): string[] {
  const found = findSecrets([
    ...run.steps.map((s): [string, unknown] => [s.kind === 'shutdown' ? s.kind : s.channel, answer(s)]),
    ...run.pushes.map((p): [string, unknown] => [`push ${p.channel}`, p.args]),
    ...run.local.map((c): [string, unknown] => [`native ${c.api}`, c.args]),
    ...run.llm.map((r): [string, unknown] => ['model request', r]),
    ...[...disk.tables].flatMap(([file, t]) => Object.keys(t).filter((name) => name !== 'adf_identity').map((name): [string, unknown] => [`${agentName(file)} ${name}`, t[name].rows])),
    ...disk.files,
    ['Studio\'s log', log],
  ], secrets)
  const revealed = scenario.reveals?.(remote) ?? []
  return [
    ...found.filter((f) => !revealed.some(([place, value]) => place === f.place && value === f.value)).map((f) => `secret: ${f.name} in ${f.place}`),
    ...revealed.filter(([place, value]) => !found.some((f) => place === f.place && value === f.value)).map(([place]) => `the scenario reveals a secret in ${place}, which is not there`),
  ]
}

function codeAccessProblems({ run, stored }: RuleInput): string[] {
  const allowed = run.steps.flatMap((s) => (s.kind === 'invoke' && s.channel === IPC.IDENTITY_SET_CODE_ACCESS ? [(s.args[0] as { purpose: string }).purpose] : []))
  return [...new Set(stored.flatMap(codeReadable))].filter((row) => !allowed.some((purpose) => row.endsWith(` ${purpose}`))).map((row) => `the agent's code may read ${row}`)
}

function contentProblems({ run, stored, disk: { tables } }: RuleInput): string[] {
  const out: string[] = []
  const same: Same = (what, shown, expected) => {
    if (!isDeepStrictEqual(shown, expected)) out.push(`${what} is ${short(shown)}, not ${short(expected)}`)
  }
  const agents = agentsOf(stored)
  const chat = checkStoredChats(run, tables, agents, same, out)
  checkEvents(run, agents, chat, same, out)
  checkNames(run, agents, same, out)
  return out
}

type Same = (what: string, shown: unknown, expected: unknown) => void
type Agents = Map<string, { id: unknown; names: Set<unknown> }>

/** The agents' ids and names, as stored at any time of the run. */
function agentsOf(stored: Stored[]): Agents {
  const agents = new Map() as Agents
  for (const { fields } of stored) {
    for (const [path, value] of fields) {
      const [, file, field] = /^(.*\.adf)\.config\.(id|name|handle)$/.exec(path) ?? []
      if (!file) continue
      const agent = agents.get(file) ?? { id: null, names: new Set() }
      agents.set(file, agent)
      if (field === 'id') agent.id = value
      else agent.names.add(value)
    }
  }
  return agents
}

/** A name, handle or id shown beside an agent's file is that agent's. */
function checkNames(run: RunRecord, agents: Agents, same: Same, out: string[]): void {
  const check = (where: string, value: unknown): void => {
    if (!value || typeof value !== 'object') return
    const v = value as Record<string, unknown>
    const agent = agents.get(String(v.filePath))
    if (agent) {
      for (const field of ['handle', 'agentName', 'agentHandle']) if (typeof v[field] === 'string' && !agent.names.has(v[field])) out.push(`${where} calls ${agentName(v.filePath)} ${field} ${short(v[field])}`)
      if (typeof v.agentId === 'string') same(`${where} agentId of ${agentName(v.filePath)}`, v.agentId, agent.id)
    }
    for (const child of Object.values(v)) check(where, child)
  }
  for (const push of run.pushes) check(`push ${push.channel}`, untagged(push.args).args)
  for (const step of run.steps) check(step.kind === 'shutdown' ? step.kind : step.channel, answer(step))
}

/** What the agents stored is what the model said and asked; answers it for checkEvents. */
function checkStoredChats(run: RunRecord, tables: RuleInput['disk']['tables'], agents: Agents, same: Same, out: string[]) {
  const idOf = (file: unknown) => agents.get(String(file))?.id
  const replies = run.llm.flatMap((r) => (r.reply && !r.isPreflight ? [{ model: r.model, ...r.reply }] : []))
  const calls = new Map(replies.flatMap((r) => r.toolCalls.map((c) => [c.id, c] as const)))
  const uses = new Map<unknown, unknown>()
  const results = new Map<string, { agent: unknown; seq: number; block: Block }>()
  const tasks = new Map<string, { agent: unknown; tool: string; input: Record<string, unknown> }>()
  for (const [file, t] of tables) {
    for (const row of (t.adf_loop?.rows ?? []) as Array<{ seq: number; content_json: unknown; model: string | null; tokens: string | null; role: string }>) {
      for (const block of (typeof row.content_json === 'string' ? JSON.parse(row.content_json) : (row.content_json as { brotliJson: unknown }).brotliJson) as Block[]) {
        if (block.type === 'tool_use') uses.set(block.id, { name: block.name, input: block.input })
        if (block.type === 'tool_result') results.set(block.tool_use_id!, { agent: idOf(file), seq: row.seq, block })
      }
      if (row.role === 'assistant' && row.tokens) checkUsage(`${agentName(file)} row ${row.seq}`, row.model, JSON.parse(row.tokens))
    }
    for (const row of (t.adf_tasks?.rows ?? []) as Array<{ id: string; tool: string; args: string }>) tasks.set(row.id, { agent: idOf(file), tool: row.tool, input: JSON.parse(row.args) })
  }
  function checkUsage(where: string, model: unknown, usage: { input?: number; output?: number }): void {
    if (!replies.some((r) => r.model === model && r.usage.input === usage.input && r.usage.output === usage.output)) out.push(`${where} has the usage ${short(usage)} of ${short(model)}, which no reply had`)
  }
  for (const [id, use] of uses) if (calls.has(String(id))) same(`the stored call ${id}`, use, { name: calls.get(String(id))!.name, input: calls.get(String(id))!.input })
  for (const [id, task] of tasks) {
    const asked = [...calls.values()].filter((c) => c.name === task.tool)
    if (asked.length && !asked.some((c) => isDeepStrictEqual(c.input, task.input))) out.push(`the task ${id} has the input ${short(task.input)}, which the model did not send`)
  }
  return { replies, calls, results, tasks, checkUsage }
}

/** The open agent's and the background agents' events, and the approvals, show what checkStoredChats read. */
function checkEvents(run: RunRecord, agents: Agents, { replies, calls, results, tasks, checkUsage }: ReturnType<typeof checkStoredChats>, same: Same, out: string[]): void {
  const idOf = (file: unknown) => agents.get(String(file))?.id
  const approval = (where: string, id: string, name: unknown, input: unknown) => {
    const task = tasks.get(id)
    if (!task) return void out.push(`${where} is about no stored task`)
    same(`${where}: the tool`, name, task.tool)
    if (input !== undefined || where.startsWith('the approval event')) same(`${where}: the input`, input, task.input)
  }
  /** The open file's agent when a push came; while a file opens, either. */
  const openAt = (seq: number, remote: boolean): unknown[] => {
    const opens = run.steps.flatMap((s) => (s.kind === 'invoke' && s.channel === IPC.FILE_OPEN && untagged(s.args).remote === remote ? [{ ...s.pushes, id: idOf((untagged(s.args).args[0] as { filePath: string }).filePath) }] : []))
    const [last, previous] = opens.filter((o) => o.before <= seq).reverse()
    return !last ? [] : seq <= last.after ? [last.id, previous?.id] : [last.id]
  }
  const asked = new Map<string, Record<string, unknown>>()
  const text = new Map<string, string>()
  const events = run.pushes.flatMap((push) => {
    const { remote, args } = untagged(push.args)
    if (push.channel !== IPC.AGENT_EVENT && push.channel !== IPC.BACKGROUND_AGENT_EVENT_BATCH) return []
    return ([args[0]].flat() as Event[]).map((event) => ({ event, p: event.payload ?? {}, agent: push.channel === IPC.AGENT_EVENT ? openAt(push.seq, remote) : [idOf(event.payload?.filePath)] }))
  })
  events.forEach(({ event, p, agent }, i) => {
    const streamed = `${agent[0]} ${event.loop}`
    if (event.type === 'text_delta_batch') text.set(streamed, (text.get(streamed) ?? '') + (p.deltas as string[]).join(''))
    else if (/^(response_metadata|turn_complete|tool_call_start)$/.test(event.type ?? '') && text.get(streamed)) {
      if (!replies.some((r) => r.text.startsWith(text.get(streamed)!))) out.push(`the streamed text ${short(text.get(streamed))} is no reply of the model`)
      text.delete(streamed)
    }
    if (event.type === 'response_metadata' && p.estimated !== true) checkUsage('a usage event', p.model, p.usage as object)
    if (event.type === 'turn_complete' && plain(p.content) && !replies.some((r) => r.text === plain(p.content))) out.push(`a turn ended with ${short(p.content)}, which the model did not say`)
    if (event.type === 'tool_call_start') same(`the call ${p.id} shown`, { name: p.name, input: p.input }, { name: calls.get(String(p.id))?.name, input: calls.get(String(p.id))?.input })
    if (event.type === 'tool_approval_request') {
      asked.set(String(p.requestId), p)
      approval(`the approval event ${p.requestId}`, String(p.requestId), p.name, p.input)
    }
    if (event.type !== 'tool_call_result') return
    // The stored text, and the `loop_seq` after it names its stored row (the chat's Rewind and Fork go by that number).
    const id = String(p.id)
    const row = results.get(id)
    if (!row) return void out.push(`the tool result ${id} is not in the stored chat`)
    const result = p.result as { content?: unknown; isError?: boolean } | undefined
    if (!agent.includes(row.agent)) out.push(`the tool result ${id} was shown for another agent`)
    if (!plain(result?.content)) out.push(`the tool result ${id} is empty`)
    same(`the tool result ${id}`, { name: p.name, content: result?.content, error: !!result?.isError }, { name: calls.get(id)?.name, content: row.block.content, error: !!row.block.is_error })
    same(`the loop_seq of ${id}`, events.slice(i).filter((e) => e.event.type === 'loop_seq' && (e.p.toolUseIds as string[]).includes(id)).map((e) => e.p.seq), [row.seq])
  })
  type Entry = Record<string, unknown> & { requestId: string; kind: string; filePath: string; toolName?: string; input?: unknown; preview: string }
  for (const push of run.pushes.filter((p) => p.channel === IPC.APPROVALS_CHANGED)) {
    const { pending = [], history = [] } = (untagged(push.args).args[0] ?? {}) as { pending?: Entry[]; history?: Entry[] }
    for (const entry of [...pending, ...history].filter((e) => e.kind === 'approval')) {
      approval(`the pending approval ${entry.requestId}`, entry.requestId, entry.toolName, entry.input)
      const event = asked.get(entry.requestId)
      if (event && pending.includes(entry)) for (const field of ['reason', 'description', 'protection', 'canAlwaysApprove', 'alwaysApproveBlockedReason'] as const) same(`the ${field} of the approval ${entry.requestId}`, entry[field], event[field])
      const task = tasks.get(entry.requestId)
      if (task) same(`the agent of the approval ${entry.requestId}`, idOf(entry.filePath), task.agent)
      for (const name of Object.keys(task?.input ?? {})) if (!entry.preview.includes(name) && !entry.preview.endsWith('…')) out.push(`the preview ${short(entry.preview)} leaves out ${name}`)
    }
  }
}

function pathProblems({ env, scenario, run, remote, sent }: RuleInput): string[] {
  const norm = (path: string) => path.replace(/\\+|%5c|%2f/gi, '/').replace(/%3a/gi, ':').toLowerCase()
  const textOf = (value: unknown) => norm(JSON.stringify(value, (_key, v: { runtimeId?: unknown } | null) => (/^remote/.test(String(v?.runtimeId ?? '')) ? undefined : v)) ?? '')
  const startsWith = (text: string, folder: string, at: number) => text.startsWith(norm(folder), at) && !/[\w-]/.test(text[at + folder.length] ?? '')
  // Studio's folders of this run, the checkout and the owner's real home.
  const here = [env.root, ...env.directories, process.cwd(), userInfo().homedir]
  const theirs = remote ? [env.agentsDir] : env.directories.filter((d) => /-(remote|impostor)-/.test(d))
  const out = new Set<string>()
  /** `but`: the daemon's own folders, which lie in one of `folders`. */
  const forbid = (where: string, value: unknown, folders: readonly string[], but: readonly string[] = []) => {
    const text = textOf(value)
    for (const folder of folders) {
      for (let at = text.indexOf(norm(folder)); at >= 0; at = text.indexOf(norm(folder), at + 1)) {
        if (startsWith(text, folder, at) && !but.some((f) => startsWith(text, f, at))) return void out.add(`${where} names ${text.slice(at, at + 200).split('"')[0].replace(/^.*?\/adf-sd-[^/]+/, '<run>')}, a folder of the other computer`)
      }
    }
  }
  for (const [where, value, args] of [
    ...run.steps.map((s) => [s.kind === 'shutdown' ? s.kind : s.channel, answer(s), 'args' in s ? s.args : []] as const),
    ...run.pushes.map((p) => [`push ${p.channel}`, untagged(p.args).args, p.args] as const),
  ]) {
    if (remote) forbid(where, value, here, [env.agentsDir])
    else if (untagged(args).remote) forbid(where, value, here, theirs)
    else forbid(where, value, theirs)
  }
  for (const request of sent) forbid('a request to the remote daemon', request, here, remote ? [env.agentsDir] : theirs)
  for (const [key, value] of Object.entries(run.state.userDataJson['studio-client-settings.json'] ?? {})) if (!/^(remote|runtime)RecentFiles$/.test(key)) forbid(`Studio's setting ${key}`, value, theirs)
  for (const call of run.local) if (/^(app\.|shell\.|dialog\.show(Open|Save))/.test(call.api)) forbid(`native ${call.api}`, call.args, theirs)
  const allowed = scenario.paths?.(remote) ?? []
  return [...out].filter((problem) => !allowed.some((place) => problem.startsWith(`${place} names `)))
}
