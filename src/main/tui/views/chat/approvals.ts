// Approval actions shared by the chat keys, the dock's buttons (mouse mode)
// and /approve, /reject. Parity with Studio: approve, always approve (the
// daemon un-restricts the tool; never offered for protection overrides),
// reject, reject with feedback (the agent sees the text), details.

import type { TaskListEntry } from '../../api/types'
import type { TuiActions } from '../../state/store'
import * as computeNs from '../../../cli/compute'
import * as approvalTextNs from '../../../../shared/utils/approval-text'
import { cjs } from '../../interop'
import { previewJson, wrappedHeight } from '../../ui/text'
import { parseArgs } from './model'

const { printableResult } = cjs(computeNs)
const { approvalQuestion } = cjs(approvalTextNs)

export const FEEDBACK_OVERLAY = 'chat.deny'

/** Why "always approve" is not offered for this call, or null when it is. */
export function alwaysBlocked(task: Pick<TaskListEntry, 'canAlwaysApprove' | 'alwaysApproveBlockedReason'>): string | null {
  if (task.canAlwaysApprove === false) return task.alwaysApproveBlockedReason || 'one-time approval only'
  return null
}

/** Always approve after a confirm (it is persistent). False when refused or cancelled. */
export async function alwaysApprove(actions: TuiActions, agentId: string, agentLabel: string, task: TaskListEntry): Promise<boolean> {
  const blocked = alwaysBlocked(task)
  if (blocked) {
    actions.toast(`Always approve is not available for ${task.tool}: ${blocked}. Approve it once (y) instead.`, 'warn', 5000)
    return false
  }
  const ok = await actions.confirm({
    title: 'Always approve',
    message: `Always approve ${task.tool} for ${agentLabel}? It won't ask again (undo in Inspect › Config › tools). This call runs now.`,
    confirmLabel: 'Always approve',
  })
  if (!ok) return false
  return actions.alwaysApproveTask(agentId, task.id)
}

/** Columns of a confirm's text (Modal: 60, less its border and padding), less a few that word wrap leaves empty. */
const CONFIRM_COLUMNS = 48
/** Rows a confirm needs around the list: frame, title, hints, the first and the last sentence. */
const CONFIRM_ROWS = 14

/**
 * Approve every restricted call in `tasks` after one question that lists
 * them. The yes covers the calls it showed: what does not fit on the screen,
 * and what arrives later, is asked again. A call that the daemon does not
 * describe can be a protection override, so it is left out too. Resolves true
 * when it approved any.
 */
export async function approveAll(actions: TuiActions, agentId: string, agentLabel: string, tasks: TaskListEntry[], rows = process.stdout.rows || 24): Promise<boolean> {
  const reason = (t: TaskListEntry) => approvalQuestion(t.approval_meta).reason
  const gated = tasks.filter(t => reason(t) === 'restricted')
  const overrides = tasks.filter(t => reason(t) === 'protection').length
  const unknown = tasks.length - gated.length - overrides
  const alone = [
    overrides && `${overrides} protection override${overrides === 1 ? '' : 's'} must be approved one by one.`,
    unknown && `${unknown} call${unknown === 1 ? '' : 's'} that this daemon does not describe must be approved one by one.`,
  ].filter(Boolean).join(' ')
  if (gated.length === 0) {
    actions.toast(['Nothing to approve together.', alone].filter(Boolean).join(' '), alone ? 'warn' : 'info')
    return false
  }
  const lines: string[] = []
  let room = rows - CONFIRM_ROWS
  for (const task of gated) {
    const line = `${lines.length + 1}. ${printableResult(task.tool)}: ${printableResult(approvalQuestion(task.approval_meta).text ?? previewJson(parseArgs(task.args), 160))}`
    if ((room -= wrappedHeight(line, CONFIRM_COLUMNS)) < 0) break
    lines.push(line)
  }
  const shown = gated.slice(0, lines.length)
  if (shown.length === 0) {
    actions.toast('The screen is too small to show the first call. Approve it alone (y), or enlarge the terminal.', 'warn', 5000)
    return false
  }
  const rest = gated.length - shown.length
  const ok = await actions.confirm({
    title: 'Approve all',
    message: [
      `Approve ${shown.length === 1 ? 'this call' : `these ${shown.length} calls`} of ${printableResult(agentLabel)}?`,
      ...lines,
      [rest > 0 && `${rest} more ${rest === 1 ? 'call does' : 'calls do'} not fit here: repeat this for ${rest === 1 ? 'it' : 'them'}.`, alone].filter(Boolean).join(' '),
    ].filter(Boolean).join('\n'),
    confirmLabel: 'Approve',
  })
  if (!ok) return false
  await actions.approveTasks(agentId, shown.map(t => t.id))
  return true
}

/** Reject with feedback: a text box; the agent sees the text. */
export function rejectWithFeedback(actions: TuiActions, agentId: string, task: Pick<TaskListEntry, 'id' | 'tool'>): void {
  actions.pushOverlay({ kind: FEEDBACK_OVERLAY, props: { agentId, taskId: task.id, tool: task.tool } })
}
