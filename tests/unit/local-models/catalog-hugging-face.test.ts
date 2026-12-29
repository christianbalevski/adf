import { describe, expect, it } from 'vitest'
import { createHuggingFace } from '../../../src/main/local-models/catalog/hugging-face'

type Reply = { status?: number; headers?: Record<string, string>; body?: BodyInit }

function hub(reply: (url: URL) => Reply, token?: string) {
  const requests: { url: string; headers: Record<string, string> }[] = []
  const fetchMock = (async (url: string, init: RequestInit) => {
    requests.push({ url, headers: init.headers as Record<string, string> })
    const { status = 200, headers, body = '{}' } = reply(new URL(url))
    return new Response(status >= 300 && status < 400 ? null : body, { status, headers })
  }) as unknown as typeof fetch
  return { requests, client: createHuggingFace({ fetch: fetchMock, getToken: () => token }) }
}

describe('createHuggingFace', () => {
  it('sends the token to huggingface.co only', async () => {
    const { client, requests } = hub((url) => url.hostname === 'huggingface.co'
      ? { status: 302, headers: { location: 'https://cdn.example.com/file?signature=1' } }
      : { status: 206, body: new Uint8Array([1, 2, 3]) }, 'secret')
    expect([...await client.file('org/model', 'a b/M-Q4_0.gguf')(0, 3)]).toEqual([1, 2, 3])
    expect(requests.map(({ url, headers }) => [url, headers.authorization, headers.range])).toEqual([
      ['https://huggingface.co/org/model/resolve/main/a%20b/M-Q4_0.gguf', 'Bearer secret', 'bytes=0-2'],
      ['https://cdn.example.com/file?signature=1', undefined, 'bytes=0-2'],
    ])
  })

  it('follows redirects to https only, and not without end', async () => {
    const plain = hub(() => ({ status: 302, headers: { location: 'http://cdn.example.com/x' } }))
    await expect(plain.client.json('/api')).rejects.toMatchObject({ code: 'network' })
    expect(plain.requests).toHaveLength(1)
    const loop = hub(() => ({ status: 307, headers: { location: '/again' } }))
    await expect(loop.client.json('/api')).rejects.toMatchObject({ code: 'network' })
    expect(loop.requests.length).toBeLessThan(10)
  })

  it('does not read a whole file when the host ignores the range', async () => {
    const { client } = hub(() => ({ status: 200, body: 'x'.repeat(100) }))
    await expect(client.file('org/model', 'M.gguf')(0, 10)).rejects.toMatchObject({ code: 'network' })
  })

  it('gives the cursor of the next page and keeps an answer for some minutes', async () => {
    const { client, requests } = hub(() => ({ headers: { link: '<https://huggingface.co/api/models?cursor=abc%3D>; rel="next"' }, body: '[1]' }))
    expect(await client.json('/api/models')).toEqual({ body: [1], next: 'abc=' })
    await client.json('/api/models')
    expect(requests).toHaveLength(1)
  })

  it('does not keep a failure', async () => {
    let status = 500
    const { client } = hub(() => ({ status }))
    await expect(client.json('/api')).rejects.toMatchObject({ code: 'network' })
    status = 200
    expect((await client.json('/api')).body).toEqual({})
  })

  it.each([
    [429, undefined, 'network', 'Try again in 40 seconds'],
    [404, undefined, 'model_not_found', 'no such repository'],
    [401, undefined, 'model_not_found', 'no such repository'],
    [401, 'secret', 'gated', 'refused the token'],
    [403, 'secret', 'gated', 'Accept its terms'],
    [503, undefined, 'network', '503'],
  ])('explains status %i (token: %s)', async (status, token, code, message) => {
    const { client } = hub(() => ({ status, headers: { ratelimit: '"api";r=0;t=40' } }), token)
    await expect(client.json('/api')).rejects.toMatchObject({ code, message: expect.stringContaining(message) })
  })

  it('says when there is no connection', async () => {
    const client = createHuggingFace({ fetch: (async () => { throw new TypeError('fetch failed') }) as typeof fetch, getToken: () => undefined })
    await expect(client.json('/api')).rejects.toMatchObject({ code: 'network', message: expect.stringContaining('cannot be reached') })
  })
})
