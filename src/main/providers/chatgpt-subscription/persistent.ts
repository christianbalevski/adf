/**
 * Codex's `persistent` reasoning level on the ChatGPT backend. The agent file
 * keeps `persistent`; the wire carries `disabled`
 * (codex-rs/protocol/src/openai_models/reasoning_effort.rs). The model's
 * catalog entry supplies instructions and a time budget, which Codex adds as
 * developer messages (codex-rs/core/src/context/world_state/persistent_mode.rs).
 */

export const PERSISTENT_LEVEL = 'persistent'
export const PERSISTENT_WIRE_EFFORT = 'disabled'

export interface PersistentTurnBudget {
  instructions: string
  /** `{{ deadline }}` expands to a UTC timestamp. */
  deadlineTemplate: string
  budgetSeconds: number
  refreshIntervalSeconds?: number
}

/** `model_messages.persistent_instructions` and `persistent_turn_budget` of one catalog entry. */
export interface PersistentMessages {
  instructions?: string
  turnBudget?: PersistentTurnBudget
}

// ADF's counterparts of the Codex tools the template names: `say` reaches the
// owner without ending the turn; `ask` puts a question to the owner and waits.
const ASYNC_MESSAGE_TOOL = 'say'
const APPROVAL_TOOL = 'ask'

const fill = (template: string, name: string, value: string): string => template.split(`{{ ${name} }}`).join(value)

/** Codex's PersistentModeState::new: the channel clause is empty when no approval tool is offered. */
export function renderPersistentInstructions(template: string, toolNames: ReadonlySet<string>): string {
  const channel = toolNames.has(APPROVAL_TOOL) ? ` via ${APPROVAL_TOOL}` : ''
  return fill(fill(template.trim(), 'approval_request_channel', channel), 'async_message_tool', ASYNC_MESSAGE_TOOL)
}

/** Codex's CurrentTimeReminder format: `2026-12-12 15:04:05 UTC`. */
export function formatUtc(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')} UTC`
}

export function renderDeadline(template: string, deadlineMs: number): string {
  return fill(template, 'deadline', formatUtc(deadlineMs))
}

/**
 * The text persistent mode adds to one request. `lead` is stable and goes
 * first in the input, where it stays in the prompt cache; `deadline` moves
 * with each renewal, so it goes last.
 */
export interface PersistentContext {
  lead: string[]
  deadline?: string
}

export function buildPersistentContext(messages: PersistentMessages, toolNames: ReadonlySet<string>, deadlineMs?: number): PersistentContext {
  const lead: string[] = []
  const instructions = messages.instructions ? renderPersistentInstructions(messages.instructions, toolNames) : ''
  if (instructions) lead.push(`<persistent_mode>\n${instructions}\n</persistent_mode>`)
  const budget = messages.turnBudget
  if (!budget) return { lead }
  lead.push(`<developer_instructions>${budget.instructions}</developer_instructions>`)
  return deadlineMs === undefined ? { lead } : { lead, deadline: renderDeadline(budget.deadlineTemplate, deadlineMs) }
}

/** The text items `buildPersistentContext` returned, in wire order. */
export function persistentTexts(context: PersistentContext): string[] {
  return context.deadline ? [...context.lead, context.deadline] : context.lead
}

/** Add the context to a Responses body as developer messages, the role Codex uses. */
export function addPersistentContext(body: Record<string, unknown>, context: PersistentContext): void {
  const developer = (text: string) => ({ role: 'developer', content: [{ type: 'input_text', text }] })
  const input = Array.isArray(body.input) ? body.input : []
  body.input = [...context.lead.map(developer), ...input, ...(context.deadline ? [developer(context.deadline)] : [])]
}

const MAX_CONVERSATIONS = 256

/**
 * Budget start per conversation (agent + loop). The provider never sees an
 * ADF turn begin, and an ADF agent that waits on a timer ends its turn, so
 * one budget spans the turns of a persistent stretch of work. As in Codex, the
 * deadline renews on the first request `refreshIntervalSeconds` after the
 * budget started; a request after the deadline starts a fresh budget, the way
 * Codex does after a long sleep (codex-rs/core/src/session/time_reminder.rs).
 */
export class PersistentBudgetClock {
  private starts = new Map<string, number>()

  deadline(conversation: string, budget: PersistentTurnBudget, now: number): number {
    const budgetMs = budget.budgetSeconds * 1000
    const refreshMs = (budget.refreshIntervalSeconds ?? 0) * 1000
    let start = this.starts.get(conversation)
    if (start === undefined || now >= start + budgetMs || (refreshMs > 0 && now - start >= refreshMs)) {
      start = now
      this.starts.delete(conversation)
      if (this.starts.size >= MAX_CONVERSATIONS) this.starts.delete(this.starts.keys().next().value as string)
      this.starts.set(conversation, start)
    }
    return start + budgetMs
  }
}
