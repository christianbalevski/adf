import { TASK_RUN_AGENT_STOPPED, type AdfWorkspace } from '../adf/adf-workspace'
import type { ToolResult } from '../../shared/types/tool.types'

/** The `on_task_complete` feed both task runners report to. */
export type TaskCompletedFn = (
  taskId: string, tool: string, status: string, result?: string, error?: string, sideEffects?: { endTurn?: boolean },
) => void

/**
 * Run an `adf_tasks` row's tool call to its end — the one path every `_async`
 * run takes. Marks the task running, hands `run` the signal cancelTask and
 * abortTaskRuns abort, then writes and reports the outcome exactly once, when
 * `run` has returned. An aborted run is written `cancelled` only then, whatever
 * it returned: until it returns the row stays `running`, since the work may
 * still be going on. A cancelled run reports `cancelled`; a run stopped with
 * its agent reports nothing.
 *
 * `run` returns null when it parked the task itself (a protection denial now
 * awaiting approval): nothing is written or reported. Nothing runs when the
 * task could not start (cancelled before it ran). Read the row for the outcome.
 *
 * `report` is called at the end, so pass a thunk that reads the owner's
 * current callback: teardown clears it to silence runs that settle later.
 */
export async function runTask(
  workspace: AdfWorkspace,
  taskId: string,
  tool: string,
  report: TaskCompletedFn,
  run: (signal: AbortSignal) => Promise<ToolResult | null>,
): Promise<void> {
  const signal = workspace.startTaskRun(taskId)
  if (!signal) return
  let result: ToolResult | null
  try {
    result = await run(signal)
  } catch (err) {
    result = { content: err instanceof Error ? err.message : String(err), isError: true }
  } finally {
    workspace.endTaskRun(taskId, signal)
  }
  // The file may have closed while the run was going on (its row then says so).
  const write = (...args: Parameters<AdfWorkspace['updateTaskStatus']>): boolean => {
    try { return workspace.updateTaskStatus(...args) } catch { return false }
  }
  if (signal.aborted) {
    const agentStopped = signal.reason === TASK_RUN_AGENT_STOPPED
    if (write(taskId, 'cancelled', undefined, agentStopped ? TASK_RUN_AGENT_STOPPED.message : undefined) && !agentStopped) {
      report(taskId, tool, 'cancelled')
    }
    return
  }
  if (result === null) return
  const [status, value, error] = result.isError
    ? ['failed', undefined, result.content] as const
    : ['completed', result.content, undefined] as const
  if (write(taskId, status, value, error)) {
    report(taskId, tool, status, value, error, result.endTurn ? { endTurn: true } : undefined)
  }
}
