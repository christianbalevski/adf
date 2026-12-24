import type { ProtectionDenial } from '../../shared/types/tool.types'
import { stripInternalToolFlags } from '../tools/tool-registry'

/**
 * The protection overrides that the owner refused, by agent id (for all its
 * loops), since the owner last wrote to the agent. Kept when the agent restarts, not
 * when the daemon does.
 */
interface Refusals {
  /** What was refused: the same question in another form is not asked again. */
  questions: Set<string>
  /** Calls refused with a text from the owner: only the same call stays refused. */
  calls: Set<string>
  /**
   * Questions about a program for the owner's computer (`request`), answered
   * with no. True: without a text, so it counts towards the limit in
   * stream-binding-manager.ts, which decides what is asked again.
   */
  hostPrograms: Map<string, boolean>
}
const refusals = new Map<string, Refusals>()

/** For a refused call that is made again. */
export const ALREADY_REFUSED = 'The authorizer already rejected this override. It is not asked again before the owner sends the agent a message. Do not retry.'

/**
 * What a refusal is about. sys_update_config names the exact grants in
 * `request`: a no to one target is no answer about another. fs_transfer makes
 * a new `request` for each question.
 */
const question = (tool: string, p: ProtectionDenial): string =>
  [tool, p.kind, p.target, ...(tool === 'sys_update_config' && p.request ? [p.request] : [])].join('|')

function refusalsOf(agentId: string): Refusals {
  let known = refusals.get(agentId)
  if (!known) refusals.set(agentId, known = { questions: new Set(), calls: new Set(), hostPrograms: new Map() })
  return known
}

/** The tool and its arguments, in any order of the keys, without `_reason`: the agent's words about the call change nothing that runs. */
function sameCall(tool: string, input: unknown): string {
  const args = stripInternalToolFlags(input)
  const call = args && typeof args === 'object' && !Array.isArray(args) ? { ...args, _reason: undefined } : args
  return JSON.stringify([tool, call], (_key, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value)
}

export function isRefused(agentId: string, tool: string, protection: ProtectionDenial, input: unknown): boolean {
  const known = refusals.get(agentId)
  return !!known && (known.questions.has(question(tool, protection)) || known.calls.has(sameCall(tool, input)))
}

/** An override was refused. `ownerText`: with a text from the owner, so a corrected call is asked. */
export function noteRefusal(agentId: string, tool: string, protection: ProtectionDenial, input: unknown, ownerText?: boolean): void {
  if (protection.kind === 'host_process') return // noteHostProgramRefusal
  const known = refusalsOf(agentId)
  if (ownerText) known.calls.add(sameCall(tool, input))
  else known.questions.add(question(tool, protection))
}

/** The owner refused a program for their computer, also outside a turn: not a timeout, a Stop, or an agent that withdraws its call. */
export function noteHostProgramRefusal(agentId: string, protection: ProtectionDenial | undefined, ownerText: boolean): void {
  if (protection?.kind === 'host_process' && protection.request) refusalsOf(agentId).hostPrograms.set(protection.request, !ownerText)
}

/** The refused questions about a program for the owner's computer, and how many count towards the limit. */
export function hostProgramRefusals(agentId: string): { requests: string[]; counted: number } {
  const known = [...refusals.get(agentId)?.hostPrograms ?? []]
  return { requests: known.map(([request]) => request), counted: known.filter(([, counts]) => counts).length }
}

/**
 * The owner wrote to the agent, in any of its loops: a message, an answer to
 * `ask`, or a text with a refusal (`calls` then stay refused until the next
 * message). Only the owner's own words count, not a timeout, a Stop, code or
 * another agent.
 */
export function ownerWrote(agentId: string, as: 'message' | 'feedback' = 'message'): void {
  if (as === 'message') refusals.delete(agentId)
  else {
    const known = refusals.get(agentId)
    known?.questions.clear()
    for (const request of known?.hostPrograms.keys() ?? []) known!.hostPrograms.set(request, false)
  }
}

/** The end of a tool error about a refused override. */
export function refusalAdvice(feedback: string | undefined): string {
  const text = feedback?.trim()
  return text ? ` Feedback: ${text} Do not repeat the same call.` : ' Do not retry.'
}
