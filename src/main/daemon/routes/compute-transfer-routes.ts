// The owner's file copy between an agent's compute environments
// (`adf compute cp`, `/compute cp`).
//
//   POST /agents/:id/compute/transfer   { from, to, path, save_as? }
//
// Authenticated by the request guard like every other compute write: this
// computer's token or a paired device's. The /agents/:id prefix also puts it
// behind the open-document guard, which refuses a file another runtime runs.
//
// The copy itself is DaemonRouteDeps.computeTransfer (../compute-transfer.ts).
// It applies the agent's own allowlist and path checks; this route adds none
// and bypasses none.
//
// A copy can take minutes: each way has its own limit and an isolated
// container may have to be set up first. So the answer starts at once and
// spaces keep it going until its JSON follows; Node's fetch otherwise gives up
// after 300 s without headers or data. A copy that fails after that point
// answers 200 with success false. A client that hangs up stops the copy.

import { PassThrough } from 'node:stream'
import type { FastifyInstance } from 'fastify'
import type { ToolResult } from '../../../shared/types/tool.types'
import type { DaemonRouteContext } from './index'
import { badRequest, notFound, stringParam, unavailable } from './route-helpers'

const KEEP_ALIVE_MS = 15_000
/** How long a shutdown waits for a client to take its last answer. */
const LAST_ANSWER_MS = 500

export interface ComputeTransferInput {
  /** `vfs`, `isolated`, `shared`, `host` or an external target's alias. */
  from: string
  to: string
  path: string
  save_as?: string
}

export type ComputeTransfer = (agentId: string, input: ComputeTransferInput, opts: { signal: AbortSignal }) => Promise<ToolResult>

/** The tool answers with JSON text; anything else is passed on as a message. */
function transferDetails(content: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(content)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch { /* plain text */ }
  return { message: content }
}

export function registerComputeTransferRoutes(server: FastifyInstance, ctx: DaemonRouteContext): void {
  const open = new Set<() => Promise<void>>()
  let closing = false
  // The server's close cuts open answers off. End them with a reason first; that also stops their copies.
  server.addHook('preClose', async () => { closing = true; await Promise.all([...open].map(end => end())) })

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
    if (closing) return unavailable(reply, 'The daemon is shutting down.')
    // The client left while the guards ran: its 'close' is past, so nothing would stop the copy.
    if (reply.raw.destroyed) { reply.hijack(); return }
    const copy = new AbortController()
    const answer = new PassThrough()
    answer.write(' ')
    const keepAlive = setInterval(() => { if (!answer.destroyed) answer.write(' ') }, KEEP_ALIVE_MS)
    /** The first answer counts. */
    const finish = (body: object) => {
      clearInterval(keepAlive)
      if (!answer.destroyed && !answer.writableEnded) answer.end(JSON.stringify(body))
    }
    const closed = new Promise<void>(resolve => { reply.raw.once('close', () => resolve()) })
    const end = async () => {
      finish({ success: false, error: 'The copy did not finish: the daemon is shutting down.' })
      copy.abort()
      const late = setTimeout(() => reply.raw.destroy(), LAST_ANSWER_MS)
      await closed
      clearTimeout(late)
    }
    open.add(end)
    // Also runs after a complete answer, when nothing is left to stop.
    void closed.then(() => { open.delete(end); copy.abort() })
    void transfer(agent.id, { from, to, path, ...(saveAs && { save_as: saveAs }) }, { signal: copy.signal })
      .then(
        result => result.isError ? { success: false, error: result.content } : { success: true, transfer: transferDetails(result.content) },
        (err: unknown) => ({ success: false, error: err instanceof Error ? err.message : String(err) }))
      .then(finish)
    return reply.type('application/json; charset=utf-8').send(answer)
  })
}
