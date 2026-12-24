// The approvals hub over the daemon API: Studio's title-bar menu and the
// fleet map's pending badges (APPROVALS_*, MESH_PENDING_INTERACTIONS).
//
//   GET  /approvals                      pending + history (NotificationsSnapshot)
//   DELETE /approvals/history            clear resolved history; pending stays live
//   GET /approvals/history?before=       a bounded page of resolved history
//   GET  /approvals/input?filePath=&approvalId=
//   POST /approvals/resolve              { filePath, approvalId, approved, feedback? }
//   GET  /approvals/interactions         pending asks + approvals per agent, every loop
//
// Every executor registers its blocking requests in the process-wide
// approvalHub, whichever host built it, so the daemon's hub already holds
// every loaded agent's approvals and asks. These routes read it and resolve
// through it, exactly as Studio's handlers do. Entries are keyed by the
// agent's file path, as the snapshot reports it.

import type { FastifyInstance } from 'fastify'
import { approvalHub } from '../../runtime/approval-hub'
import { deriveHandle } from '../../utils/handle'
import type { FleetPendingInteraction } from '../../../shared/types/ipc.types'
import type { DaemonRouteContext } from './index'
import { badRequest, stringParam } from './route-helpers'

export function registerApprovalsRoutes(server: FastifyInstance, ctx: DaemonRouteContext): void {
  server.get('/approvals', async () => approvalHub.fullSnapshot())
  server.delete('/approvals/history', async () => approvalHub.clearHistory())
  server.get<{ Querystring: { before?: string } }>('/approvals/history', async (request, reply) => {
    const before = request.query.before === undefined ? undefined : Number(request.query.before)
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 0 || request.query.before?.trim() === '')) {
      return badRequest(reply, 'before must be a non-negative safe integer')
    }
    return approvalHub.historyPage(before)
  })

  // The snapshot omits each approval's raw tool input (it can be large); the
  // full-context modal fetches it here. `{}` when the entry is gone or
  // belongs to another file (Studio's handler returns undefined).
  server.get<{ Querystring: { filePath?: string; approvalId?: string } }>('/approvals/input', async (request, reply) => {
    const filePath = stringParam(request.query.filePath)
    const approvalId = stringParam(request.query.approvalId)
    if (!filePath || !approvalId) return badRequest(reply, 'filePath and approvalId are required')
    const input = approvalHub.getApprovalInput(filePath, approvalId)
    return input === undefined ? {} : { input }
  })

  // Routes into the emitting executor's own resolveApproval, the in-chat
  // card's path. A request that is gone answers { success: false, error }.
  server.post<{ Body: { filePath?: unknown; approvalId?: unknown; approved?: unknown; feedback?: unknown } }>('/approvals/resolve', async (request) => {
    const body = request.body ?? {}
    const filePath = stringParam(body.filePath)
    const approvalId = stringParam(body.approvalId)
    if (!filePath || !approvalId) return { success: false, error: 'filePath and approvalId are required' }
    const feedback = typeof body.feedback === 'string' ? body.feedback : undefined
    return approvalHub.resolve(filePath, approvalId, body.approved === true, feedback)
  })

  // The pull-shaped view of the same hub state: per agent, every loop's asks,
  // then every loop's approvals, each with its loop and approvals with the raw
  // tool input. Studio's re-attach restores each into its loop's tab.
  // Kept for out-of-band callers too, as Studio keeps the channel.
  server.get('/approvals/interactions', async (): Promise<FleetPendingInteraction[]> => {
    const handles = new Map<string, string>()
    for (const agent of ctx.runtime.listAgents()) {
      if (agent.filePath) handles.set(agent.filePath, agent.handle || deriveHandle(agent.filePath))
    }
    const pending = approvalHub.snapshot()
    const order = [...new Set(pending.map((entry) => entry.filePath))]
    const out: FleetPendingInteraction[] = []
    for (const filePath of order) {
      const handle = handles.get(filePath) ?? deriveHandle(filePath)
      const mine = pending.filter((entry) => entry.filePath === filePath)
      for (const ask of mine.filter((entry) => entry.kind === 'ask')) {
        out.push({ filePath, handle, type: 'ask', loop: ask.loop, requestId: ask.requestId, question: ask.question, questions: ask.questions })
      }
      for (const approval of mine.filter((entry) => entry.kind === 'approval')) {
        out.push({
          filePath,
          handle,
          type: 'approval',
          loop: approval.loop,
          requestId: approval.requestId,
          toolName: approval.toolName,
          input: approvalHub.getApprovalInput(filePath, approval.id),
          reason: approval.reason,
          protection: approval.protection,
          description: approval.description,
          canAlwaysApprove: approval.canAlwaysApprove,
          alwaysApproveBlockedReason: approval.alwaysApproveBlockedReason,
        })
      }
    }
    return out
  })
}
