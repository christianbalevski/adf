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
  /** The other app that made the call (runtime/harness.ts); inherited by nested calls. Absent for the agent's own work. */
  app?: string
  /** Run in a sandbox of its own, discarded after the call (the shell's `node`).
   *  Applies to this call only; nested calls do not inherit it. */
  isolated?: boolean
}

/** What a person approves besides the arguments of a call: the place it runs in. */
export interface ApprovalSubject {
  /** For the question. What the agent chose is quoted and marked. */
  description: string
  /** Differs when the same arguments would lead somewhere else. Not for people. */
  binding: string
}

export interface Tool {
  readonly name: string
  readonly description: string
  readonly inputSchema: z.ZodType<unknown>
  readonly category: ToolCategory
  /** If true, requires human-in-the-loop approval before execution */
  readonly requireApproval?: boolean

  /**
   * For a tool whose arguments name a place that is defined elsewhere: how
   * calls resolve with the setup of this moment. The question to the owner
   * shows it, and an approved call does not run once it resolves differently.
   */
  approvalSubject?(workspace: AdfWorkspace): (input: unknown) => ApprovalSubject
  execute(input: unknown, workspace: AdfWorkspace, context?: ToolCallContext): Promise<ToolResult>
  toProviderFormat(): ToolProviderFormat
}
