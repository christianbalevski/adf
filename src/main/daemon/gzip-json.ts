import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { isDirectLocal } from './remote-access/listeners'

export const gzipBytes = promisify(gzip)

export function acceptsGzip(header: string | undefined): boolean {
  if (!header) return false
  return header.split(',').some(value => {
    const [encoding, ...params] = value.split(';')
    if (encoding.trim().toLowerCase() !== 'gzip') return false
    const quality = params.map(param => param.trim()).find(param => /^q\s*=/i.test(param))
    return quality === undefined || Number(quality.slice(quality.indexOf('=') + 1)) > 0
  })
}

/** Values of an MCP server's `env` or `headers` in an agent config: the owner may have typed a key there. */
const CONFIG_SECRETS = /"(?:env|headers)":\{"/

/**
 * onSend: a successful JSON answer of at least `minBytes`, gzipped for a
 * client that is not on this computer. Callers pass only answers that carry no
 * credentials: next to text an attacker can influence, the compressed size
 * would leak them (BREACH).
 */
export async function gzipJsonAnswer(request: FastifyRequest, reply: FastifyReply, payload: unknown, minBytes: number): Promise<unknown> {
  // JSON arrives serialized. Buffers and streams (file bytes, snapshots) stay as they are.
  if (typeof payload !== 'string' || reply.statusCode !== 200) return payload
  if (!String(reply.getHeader('content-type') ?? '').includes('application/json') || reply.hasHeader('content-encoding')) return payload
  if (isDirectLocal(request.raw) || Buffer.byteLength(payload) < minBytes || CONFIG_SECRETS.test(payload)) return payload
  reply.header('Vary', 'Accept-Encoding')
  if (!acceptsGzip(request.headers['accept-encoding'])) return payload
  const compressed = await gzipBytes(payload, { level: 4 })
  reply.header('Content-Encoding', 'gzip')
  return compressed
}
