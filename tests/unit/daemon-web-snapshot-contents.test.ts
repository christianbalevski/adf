/** GET /web/snapshot against a real daemon: `contents` reaches GET /files/snapshot, and its answer reaches the browser. */
import { AgentNetworks } from '../../src/main/services/agent-network'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { AdfDatabase } from '../../src/main/adf/adf-database'
import { createDaemonHttpApi } from '../../src/main/daemon/http-api'
import { ClientSessionRegistry, runtimeDocumentHost } from '../../src/main/daemon/client-sessions'
import { daemonHostAllowList } from '../../src/main/daemon/request-guard'
import { RuntimeService } from '../../src/main/runtime/runtime-service'

it('passes contents through and forwards X-ADF-Share-Contents; an unknown value is a 400', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adf-web-snapshot-'))
  const filePath = join(directory, 'agent-1.adf')
  const db = AdfDatabase.create(filePath, { name: 'agent-1' })
  db.appendLoopEntry('main', 'user', [{ type: 'text', text: 'MARK-HISTORY' }])
  db.close()
  const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
  const sessions = new ClientSessionRegistry({ log: () => {}, documents: runtimeDocumentHost(runtime), resolveAgentId: (id) => runtime.getAgentOrDocument(id)?.id ?? null })
  let port = 0
  const token = 't'.repeat(43)
  const server = createDaemonHttpApi(runtime, {
    routes: { clientSessions: sessions },
    security: { token, localProof: 'proof', allowedHosts: () => daemonHostAllowList('127.0.0.1', port) },
  })
  try {
    await server.listen({ host: '127.0.0.1', port: 0 })
    port = (server.server.address() as { port: number }).port
    const host = `127.0.0.1:${port}`
    const headers = { host, origin: `http://${host}` }
    const launch = await server.inject({ method: 'POST', url: '/web/launch', headers: { host, authorization: `Bearer ${token}`, 'x-adf-local-proof': 'proof' } })
    const ticket = new URLSearchParams(new URL(launch.json().url).hash.slice(1)).get('ticket')
    const login = await server.inject({ method: 'POST', url: '/web/session', headers, payload: { ticket } })
    const cookie = ([login.headers['set-cookie']].flat() as string[]).find((value) => value.startsWith('adf_web_session_'))!.split(';')[0]
    const get = (extra: Record<string, string>) => server.inject({
      url: `/web/snapshot?${new URLSearchParams({ clientId: 'browser-snapshot-tab-1', storageScope: login.json().storageScope, mode: 'share', path: filePath, ...extra })}`,
      headers: { ...headers, cookie },
    })
    for (const [extra, contents] of [[{ contents: 'agent' }, 'agent'], [{ contents: 'full' }, 'full'], [{}, 'full']] as const) {
      const res = await get(extra)
      expect(res.statusCode, res.body.slice(0, 200)).toBe(200)
      expect(res.headers['x-adf-share-contents']).toBe(contents)
      expect(res.rawPayload.includes('MARK-HISTORY')).toBe(contents === 'full')
    }
    expect((await get({ lineage: 'true' })).headers['x-adf-share-lineage']).toBe('none') // agent-1 here has no signing key
    const some = await get({ contents: 'full', omit: '["adf_loop"]' })
    expect([some.headers['x-adf-share-omitted'], some.rawPayload.includes('MARK-HISTORY')]).toEqual(['1', false])
    expect((await get({ omit: 'adf_loop' })).statusCode).toBe(400)
    expect((await get({ lineage: 'maybe' })).statusCode).toBe(400)
    const refused = await get({ contents: 'everything' })
    expect(refused.statusCode).toBe(400)
    expect(refused.json().code).toBe('invalid_snapshot')
    await server.inject({ method: 'DELETE', url: '/web/session', headers: { ...headers, cookie } })
  } finally {
    await server.close()
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})
