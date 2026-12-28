// What `adf connect` needs beyond files and history: calls to the agent's own
// tools, and turns held in another app (docs/design/harness-attach.md).

import type { FastifyInstance, FastifyReply } from 'fastify'
import { RuntimeLoopError, type RuntimeService } from '../../runtime/runtime-service'
import type { HarnessInfo, HarnessTurn } from '../../../shared/types/harness.types'
import type { DaemonRouteContext } from './index'
import { badRequest, notFound, serverError } from './route-helpers'

const MAX_MESSAGES = 200

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const shortText = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= max

function readHarness(value: unknown): HarnessInfo | null {
  if (!isRecord(value) || !shortText(value.name, 100)) return null
  if (value.version !== undefined && !shortText(value.version, 100)) return null
  return { name: value.name, ...(value.version ? { version: value.version as string } : {}) }
}

function readTurn(body: unknown): HarnessTurn | string {
  if (!isRecord(body)) return 'The body must be a JSON object.'
  const harness = readHarness(body.harness)
  if (!harness) return 'harness needs a name of at most 100 characters.'
  if (typeof body.key !== 'string' || !/^[\w:.-]{1,200}$/.test(body.key)) return 'key must be 1 to 200 letters, digits, or the characters _ : . -'
  if (body.loop !== undefined && typeof body.loop !== 'string') return 'loop must be a string.'
  if (body.model !== undefined && !shortText(body.model, 200)) return 'model must be a string of at most 200 characters.'
  const { messages } = body
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_MESSAGES) return `messages must hold 1 to ${MAX_MESSAGES} messages.`
  const read: HarnessTurn['messages'] = []
  for (const message of messages) {
    if (!isRecord(message) || (message.role !== 'user' && message.role !== 'assistant') || typeof message.text !== 'string' || !message.text.trim()) {
      return 'Each message needs a role (user or assistant) and a text.'
    }
    read.push({ role: message.role, text: message.text })
  }
  return { key: body.key, harness, messages: read, ...(body.loop ? { loop: body.loop } : {}), ...(body.model ? { model: body.model } : {}) }
}

function runtimeError(reply: FastifyReply, err: unknown) {
  if (!(err instanceof RuntimeLoopError)) return serverError(reply, err)
  return reply.code(err.statusCode).send({ ...(err.details ?? {}), error: err.message, code: err.code ?? (err.statusCode === 404 ? 'not_found' : 'conflict') })
}

const known = (runtime: RuntimeService, id: string): boolean => !!runtime.getAgentOrDocument(id)

export function registerHarnessRoutes(server: FastifyInstance, { runtime }: DaemonRouteContext): void {
  server.post<{ Params: { id: string; name: string }; Body: unknown }>('/agents/:id/tools/:name/call', async (request, reply) => {
    const { id, name } = request.params
    if (!known(runtime, id)) return notFound(reply, `Unknown agent "${id}"`)
    const body = request.body
    const harness = isRecord(body) ? readHarness(body.harness) : null
    if (!isRecord(body) || !harness) return badRequest(reply, 'harness needs a name of at most 100 characters.')
    if (body.input !== undefined && !isRecord(body.input)) return badRequest(reply, 'input must be a JSON object.')
    try {
      return await runtime.callAgentTool(id, name, body.input ?? {}, harness)
    } catch (err) {
      return runtimeError(reply, err)
    }
  })

  server.post<{ Params: { id: string }; Body: unknown }>('/agents/:id/turns/record', async (request, reply) => {
    const { id } = request.params
    if (!known(runtime, id)) return notFound(reply, `Unknown agent "${id}"`)
    const turn = readTurn(request.body)
    if (typeof turn === 'string') return badRequest(reply, turn)
    try {
      const result = await runtime.recordHarnessTurn(id, turn)
      return await reply.code(result.duplicate ? 200 : 201).send(result)
    } catch (err) {
      return runtimeError(reply, err)
    }
  })
}
