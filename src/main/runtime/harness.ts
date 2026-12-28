// What another app (a harness, reached through `adf connect`) may do with an
// agent: call one of its tools, and add a finished conversation turn to its
// history. Neither runs a model turn.

import { CODE_EXECUTION_METHODS } from './adf-call-handler'
import type { AdfCallHandler } from './adf-call-handler'
import { withAuthorization } from './authorization-context'
import { withLoop, withSource } from './execution-context'
import type { AdfWorkspace } from '../adf/adf-workspace'
import { MAIN_LOOP } from '../adf/derive-loop-config'
import { untilAborted, withCallingApp } from '../tools/tool-registry'
import { readsAsRuntimeEntry } from '../../shared/utils/loop-parser'
import { needsApprovalInAdf, toolIsRestricted } from '../../shared/utils/tool-declarations'
import { toWellFormed } from '../../shared/utils/well-formed'
import type { ContentBlock } from '../../shared/types/provider.types'
import type { HarnessInfo, HarnessToolResult, HarnessTurn } from '../../shared/types/harness.types'
import type { CodeExecutionConfig } from '../../shared/types/adf-v02.types'

/** The app's name for one line of text: no control characters, and no brackets, which the runtime's markers use. */
const appName = (harness: HarnessInfo): string => toWellFormed(harness.name).replace(/[\p{C}[\]]+/gu, ' ').trim() || 'another app'

/**
 * Call a declared tool as the agent's own unauthorized code does: the owner's
 * switches, restricted tools and file protection apply (AdfCallHandler).
 * `stopped` aborts when the agent stops, which ends the call.
 */
export async function callToolForHarness(
  host: { workspace: AdfWorkspace; handler: AdfCallHandler; stopped: AbortSignal }, name: string, input: Record<string, unknown>, harness: HarnessInfo,
): Promise<HarnessToolResult> {
  const { workspace, handler } = host
  const config = workspace.getAgentConfig()
  let result: HarnessToolResult
  // handleCall also serves methods that are not tools (get_identity, model_invoke). Only declared tools are offered here.
  const method = name !== 'sys_lambda' && CODE_EXECUTION_METHODS.has(name as keyof CodeExecutionConfig)
  if (method || !config.tools.some((tool) => tool.name === name)) {
    result = { content: `${config.name} has no tool "${name}".`, isError: true, errorCode: 'NOT_FOUND' }
  } else if (name === 'sys_lambda' && (toolIsRestricted(name, config) || !config.tools.find((tool) => tool.name === name)?.enabled)) {
    // handleCall reads only code_execution for sys_lambda, not the owner's switches on the tool.
    result = toolIsRestricted(name, config)
      ? { content: needsApprovalInAdf(name), isError: true, errorCode: 'REQUIRES_AUTHORIZED_CODE' }
      : { content: `Tool "${name}" is disabled`, isError: true, errorCode: 'DISABLED' }
  } else {
    // A signal of this call alone: untilAborted tells by it whether the call itself stopped the agent.
    const signal = AbortSignal.any([host.stopped])
    const answer = await untilAborted(signal, withCallingApp(appName(harness), signal, () =>
      withSource('system:harness', config.id, () => withLoop(MAIN_LOOP, () =>
        withAuthorization(false, () => handler.handleCall(name, input))))))
    if (!answer) {
      result = { content: `${config.name} was stopped, which ended this call of ${name}. The call can have taken effect in part.`, isError: true, errorCode: 'ABORTED' }
    } else if (answer.error === undefined) {
      result = { content: typeof answer.result === 'string' ? answer.result : JSON.stringify(answer.result ?? null), isError: false }
    } else {
      result = {
        content: answer.errorCode === 'REQUIRES_AUTHORIZED_CODE' ? needsApprovalInAdf(name) : answer.error,
        isError: true,
        ...(answer.errorCode ? { errorCode: answer.errorCode } : {}),
      }
    }
  }
  // This row never holds the input or the result: either can hold private data.
  // The runtime's and the tool's own rows can hold a part, as for a call of the agent's code.
  try {
    workspace.insertLog(result.isError ? 'warn' : 'info', 'harness', 'tool_call', name, `${harness.name} called ${name}`,
      { harness: harness.name, is_error: result.isError, ...(result.errorCode ? { error_code: result.errorCode } : {}) })
  } catch { /* the agent stopped during the call */ }
  return result
}

export interface HarnessRow { role: 'user' | 'assistant'; content: ContentBlock[]; seq: number }

/**
 * Add the turn to the loop `workspace` is bound to, with its log row, in one
 * transaction. Null when the log already holds the turn's key. The caller
 * makes sure that no ADF turn is writing to the loop.
 */
export function writeHarnessTurn(workspace: AdfWorkspace, turn: HarnessTurn): HarnessRow[] | null {
  return workspace.immediateTransaction(() => {
    const known = workspace.querySQL("SELECT 1 FROM adf_logs WHERE origin = 'harness' AND event = 'turn_recorded' AND target = ? LIMIT 1", [turn.key])
    if (known.length) return null
    const rows = turn.messages.map(({ role, text }): HarnessRow => {
      // A row's kind is told by the start of its text, so the app's text must not start like the runtime's.
      const said = toWellFormed(text)
      const content: ContentBlock[] = [{ type: 'text', text: readsAsRuntimeEntry(said) ? `From ${appName(turn.harness)}: ${said}` : said }]
      return { role, content, seq: workspace.appendToLoop(role, content, role === 'assistant' ? turn.model : undefined) }
    })
    workspace.insertLog('info', 'harness', 'turn_recorded', turn.key, `Recorded a turn from ${turn.harness.name}`,
      { harness: turn.harness, first_seq: rows[0].seq, last_seq: rows[rows.length - 1].seq }, { trigger: false })
    return rows
  })
}
