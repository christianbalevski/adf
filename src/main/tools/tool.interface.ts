import type { z } from 'zod'
import type { AdfWorkspace } from '../adf/adf-workspace'
import type { ToolResult, ToolProviderFormat } from '../../shared/types/tool.types'

export type ToolCategory =
  | 'document'
  | 'filesystem'
  | 'communication'
  | 'external'
  | 'timer'
  | 'self'
  | 'general'
  | 'database'
  | 'system'

/** Per-call context the registry hands a tool. */
export interface ToolCallContext {
  /**
   * Set on every call through ToolRegistry.executeTool. Aborted when the owner
   * interrupts the turn that made the call, cancels its task, the agent stops,
   * or Kill. A tool that runs for long stops on it; until the tool returns,
   * Kill reports the call as still running.
   */
  signal?: AbortSignal
  /** Set when the call runs as an `adf_tasks` row (`_async`); inherited by nested calls. */
  taskId?: string
  /** Run in a sandbox of its own, discarded after the call (the shell's `node`).
   *  Applies to this call only; nested calls do not inherit it. */
  isolated?: boolean
}

export interface Tool {
  readonly name: string
  readonly description: string
  readonly inputSchema: z.ZodType<unknown>
  readonly category: ToolCategory
  /** If true, requires human-in-the-loop approval before execution */
  readonly requireApproval?: boolean

  execute(input: unknown, workspace: AdfWorkspace, context?: ToolCallContext): Promise<ToolResult>
  toProviderFormat(): ToolProviderFormat
}
