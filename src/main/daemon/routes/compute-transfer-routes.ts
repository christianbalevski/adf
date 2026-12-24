// The owner's file copy between an agent's compute environments
// (`adf compute cp`, `/compute cp`).
//
//   POST /agents/:id/compute/transfer   { from, to, path, save_as? }
//
// Authenticated by the request guard like every other compute write: this
// computer's token or a paired device's. The /agents/:id prefix also puts it
// behind the open-document guard, which refuses a file another runtime runs.
//
// The copy itself is DaemonRouteDeps.computeTransfer. It applies the agent's
// own allowlist and path checks; this route adds none and bypasses none.

import type { FastifyInstance } from 'fastify'
import type { ToolResult } from '../../../shared/types/tool.types'
import type { DaemonRouteContext } from './index'
import { badRequest, notFound, serverError, stringParam, unavailable } from './route-helpers'

export interface ComputeTransferInput {
  /** `vfs`, `isolated`, `shared`, `host` or an external target's alias. */
  from: string
  to: string
  path: string
  save_as?: string
}

export type ComputeTransfer = (agentId: string, input: ComputeTransferInput) => Promise<ToolResult>

/** The tool answers with JSON text; anything else is passed on as a message. */
function transferDetails(content: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(content)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch { /* plain text */ }
  return { message: content }
}

export function registerComputeTransferRoutes(server: FastifyInstance, ctx: DaemonRouteContext): void {
  server.post<{ Params: { id: string }; Body: unknown }>('/agents/:id/compute/transfer', async (request, reply) => {
    const body = (request.body && typeof request.body === 'object' ? request.body : {}) as Record<string, unknown>
    const [from, to, path] = [stringParam(body.from), stringParam(body.to), stringParam(body.path)]
    if (!from || !to || !path) return badRequest(reply, 'from, to and path must be non-empty strings')
    const saveAs = stringParam(body.save_as)
    if (body.save_as !== undefined && !saveAs) return badRequest(reply, 'save_as must be a non-empty string')
    const agent = ctx.runtime.getAgentOrDocument(request.params.id)
    if (!agent) return notFound(reply, `Unknown agent "${request.params.id}"`)
    const transfer = ctx.options.routes?.computeTransfer
    if (!transfer) return unavailable(reply, 'File transfer is not configured on this daemon.')
    try {
      const result = await transfer(agent.id, { from, to, path, ...(saveAs && { save_as: saveAs }) })
      return result.isError ? { success: false, error: result.content } : { success: true, transfer: transferDetails(result.content) }
    } catch (err) {
      return serverError(reply, err)
    }
  })
}
