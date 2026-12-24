// Approval actions shared by the chat keys, the dock's buttons (mouse mode)
// and /approve, /reject. Parity with Studio: approve, always approve (the
// daemon un-restricts the tool; never offered for protection overrides),
// reject, reject with feedback (the agent sees the text), details.

import type { TaskListEntry } from '../../api/types'
import type { TuiActions } from '../../state/store'
import * as computeNs from '../../../cli/compute'
import * as approvalTextNs from '../../../../shared/utils/approval-text'
import type { ApprovalView } from '../../../../shared/utils/approval-text'
import { cjs } from '../../interop'

const { printableResult } = cjs(computeNs)
const { approvalView, wrapRows } = cjs(approvalTextNs)

export const FEEDBACK_OVERLAY = 'chat.deny'
/** Shows the whole call, and approves it once the end was on screen. */
export const DETAILS_OVERLAY = 'chat.approval'

type ShownTask = Pick<TaskListEntry, 'tool' | 'args' | 'approval_meta'>
const views = new WeakMap<ShownTask, { view: ApprovalView; width?: number; lines?: string[] }>()

/** What the owner has to read before `task` runs. */
export function taskView(task: ShownTask): ApprovalView {
  let known = views.get(task)
  if (!known) views.set(task, known = { view: approvalView({ tool: task.tool, args: task.args, meta: task.approval_meta }) })
  return known.view
}

/** The rows of `taskView` as terminal lines. */
export function taskLines(task: ShownTask, width: number): string[] {
  const view = taskView(task)
  const known = views.get(task)!
  if (known.width !== width || !known.lines) Object.assign(known, { width, lines: wrapRows(view.rows, width) })
  return known.lines!
}

/** Open the view with the whole call. `task` serves a list that the store does not hold. */
export function readApproval(actions: TuiActions, agentId: string, task: TaskListEntry): void {
  actions.pushOverlay({ kind: DETAILS_OVERLAY, props: { agentId, taskId: task.id, tool: task.tool, task } })
}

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
 * Approve every restricted call in `tasks` after one question that shows
 * each of them whole. A call that does not fit, that was shortened on the way,
 * or that the daemon does not describe (it can be a protection override) is
 * left out, and the question says so. Resolves true when it approved any.
 */
export async function approveAll(actions: TuiActions, agentId: string, agentLabel: string, tasks: TaskListEntry[], rows = process.stdout.rows || 24): Promise<boolean> {
  const reason = (t: TaskListEntry) => taskView(t).reason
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
  const shown: TaskListEntry[] = []
  let room = rows - CONFIRM_ROWS
  for (const task of gated) {
    const call = taskLines(task, CONFIRM_COLUMNS - 4)
    if (taskView(task).cut || call.length > room) continue
    room -= call.length
    shown.push(task)
    lines.push(...call.map((text, i) => `${i === 0 ? `${shown.length}.`.padEnd(4) : '    '}${text}`))
  }
  const rest = gated.length - shown.length
  if (shown.length === 0) {
    actions.toast(`${rest === 1 ? 'The call does' : `The ${rest} calls do`} not fit here in full. Read and approve ${rest === 1 ? 'it' : 'each'} alone (v).`, 'warn', 5000)
    return false
  }
  const ok = await actions.confirm({
    title: 'Approve all',
    message: [
      `Approve ${shown.length === 1 ? 'this call' : `these ${shown.length} calls`} of ${printableResult(agentLabel)}?`,
      ...lines,
      [rest > 0 && `${rest} more ${rest === 1 ? 'call does' : 'calls do'} not fit here in full and will not be approved now.`, alone].filter(Boolean).join(' '),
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
