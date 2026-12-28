// Small helpers shared by the gap route modules (W1-D). Error bodies follow
// the daemon convention `{ error, code }` (docs/daemon/openapi.json).

import type { FastifyReply } from 'fastify'
import { AgentFileBusyError } from '../../adf/adf-database'
import { AgentConfigUnreadableError } from '../../adf/agent-config-read'
import { AdfSchemaAlteredError } from '../../adf/schema-guard'
import { RuntimeLoopError, RuntimeReviewRequiredError, type RuntimeAgentRef, type RuntimeService } from '../../runtime/runtime-service'

/** Default `code` per error status (http-api's withDefaultErrorCode, RuntimeLoopError without one). */
export const DEFAULT_ERROR_CODES: Record<number, string> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  405: 'not_supported',
  409: 'conflict',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
  500: 'internal_error',
  502: 'upstream_error',
  503: 'unavailable',
}

export function badRequest(reply: FastifyReply, error: string) {
  return reply.code(400).send({ error, code: 'bad_request' })
}

export function notFound(reply: FastifyReply, error: string) {
  return reply.code(404).send({ error, code: 'not_found' })
}

export function unavailable(reply: FastifyReply, error: string) {
  return reply.code(503).send({ error, code: 'unavailable' })
}

/** The agent file cannot be used as it is, or not while another program holds it, which is not a fault of the daemon. */
export const isUnusableFile = (err: unknown): err is AdfSchemaAlteredError | AgentConfigUnreadableError | AgentFileBusyError =>
  err instanceof AdfSchemaAlteredError || err instanceof AgentConfigUnreadableError || err instanceof AgentFileBusyError

/** The answer to an error that no route knows. An agent file that cannot be used is the file's fault, not the daemon's. */
export function serverError(reply: FastifyReply, err: unknown) {
  if (isUnusableFile(err)) {
    console.warn(`[ADF Daemon] ${err.message}`)
    return reply.code(err instanceof AgentFileBusyError ? 409 : 422).send({ error: err.message, code: err.code })
  }
  return reply.code(500).send({ error: err instanceof Error ? err.message : String(err), code: 'internal_error' })
}

/** The answer to an error of RuntimeService. */
export function handleRuntimeError(reply: FastifyReply, err: unknown) {
  if (err instanceof RuntimeLoopError) {
    return reply.code(err.statusCode).send({ ...(err.details ?? {}), error: err.message, code: err.code ?? DEFAULT_ERROR_CODES[err.statusCode] })
  }
  if (err instanceof RuntimeReviewRequiredError) {
    return reply.code(403).send({
      error: err.message,
      code: err.code,
      agentId: err.agentId,
      filePath: err.filePath,
    })
  }
  return serverError(reply, err)
}

/** A loaded agent by id, handle or name (as every /agents/:id route); sends 404 and returns null otherwise. */
export function loadedAgent(runtime: RuntimeService, id: string, reply: FastifyReply): RuntimeAgentRef | null {
  const ref = runtime.getAgent(id)
  if (ref) return ref
  void notFound(reply, `Unknown agent "${id}"`)
  return null
}

/** A query or body value that must be a non-empty string. */
export function stringParam(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** `force`-style query flags: `1`/`true` on, `0`/`false`/absent off, anything else invalid (null). */
export function flagParam(value: unknown): boolean | null {
  if (value === undefined) return false
  if (value === '1' || value === 'true' || value === true) return true
  if (value === '0' || value === 'false' || value === false) return false
  return null
}
