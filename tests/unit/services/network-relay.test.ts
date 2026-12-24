import { PassThrough } from 'node:stream'
import type { ServerHttp2Stream } from 'node:http2'
import { request } from 'node:https'
import { beforeEach, expect, it, vi } from 'vitest'
import { forwardSite } from '../../../src/main/services/network-relay'

vi.mock('node:https', async importOriginal => ({ ...await importOriginal<typeof import('node:https')>(), request: vi.fn() }))

const headers = { ':scheme': 'https', ':method': 'GET', ':authority': 'site.example', ':path': '/file' }
const sites = ['site.example']
function client() {
  return Object.assign(new PassThrough(), { respond: vi.fn() }) as unknown as ServerHttp2Stream
}
beforeEach(() => vi.clearAllMocks())

it.each([
  { ':authority': 'sub.site.example' },
  { ':authority': 'site.example:8443' },
  { ':authority': '127.0.0.1' },
  { ':authority': 'site.example@other.example' },
  { ':method': 'CONNECT' },
  { ':scheme': 'http' },
  { ':path': 'https://other.example/' },
])('rejects a bogus guest request before opening a socket %o', change => {
  const stream = client()
  forwardSite(stream, { ...headers, ...change }, sites)
  expect(stream.respond).toHaveBeenCalledWith({ ':status': 403 })
  expect(request).not.toHaveBeenCalled()
})

it('keeps the approved TLS origin and discards guest routing headers', () => {
  const outgoing = new PassThrough()
  vi.mocked(request).mockReturnValueOnce(outgoing as unknown as ReturnType<typeof request>)
  const stream = client()
  forwardSite(stream, { ...headers, ':method': 'POST', host: 'other.example', 'proxy-authorization': 'secret',
    authorization: 'Bearer test', 'transfer-encoding': 'chunked' }, sites)
  expect(request).toHaveBeenCalledWith(expect.objectContaining({
    hostname: 'site.example', method: 'POST', path: '/file', rejectUnauthorized: true,
    headers: { authorization: 'Bearer test' }, lookup: expect.any(Function),
  }), expect.any(Function))
  stream.destroy()
})
