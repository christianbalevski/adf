/**
 * MERGE GATE (W2-A × W2-B): open documents held by client sessions, in the
 * daemon's own composition: createDaemonClientSessions (client-wiring.ts,
 * what daemon/index.ts calls; asserted below) and the HTTP API serving the
 * registry it registers. A live session's document outlives the holder TTL;
 * a holder that is not a session is swept; the session's expiry releases its
 * documents. Removing the documents wiring fails this test.
 */
import { AgentNetworks } from '../src/main/services/agent-network'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdtempSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => {
  const dir = join(tmpdir(), `adf-client-documents-gate-${process.pid}`)
  return {
    app: { getPath: () => dir, on: () => {}, getName: () => 'adf-client-documents-gate', getVersion: () => '0.0.0-test' },
    safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s, 'utf-8'), decryptString: (b: Buffer) => b.toString('utf-8') },
    shell: { openExternal: async () => {} },
    ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
    BrowserWindow: class {},
    dialog: {},
  }
})

import { createDaemonHttpApi } from '../src/main/daemon/http-api'
import { createDaemonClientSessions } from '../src/main/daemon/client-wiring'
import { RuntimeService } from '../src/main/runtime/runtime-service'
import { AgentRuntimeBuilder } from '../src/main/runtime/agent-runtime-builder'
import { createHeadlessAgent, MockLLMProvider } from '../src/main/runtime/headless'
import { clearAllUmbilicalBuses } from '../src/main/runtime/umbilical-bus'
import { DaemonClient } from '../src/shared/daemon-client'

afterAll(() => clearAllUmbilicalBuses())
vi.setConfig({ testTimeout: 30_000 })

const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn() })

async function waitFor(check: () => boolean, ms = 10_000, what = 'condition'): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`)
    await new Promise(r => setTimeout(r, 20))
  }
}

function agentFile(dir: string, name: string): { filePath: string; agentId: string } {
  const filePath = join(dir, `${name}.adf`)
  const created = createHeadlessAgent({ networks: new AgentNetworks(), filePath, name, provider: new MockLLMProvider() })
  const agentId = created.workspace.getAgentConfig().id
  created.dispose()
  return { filePath, agentId }
}

describe('MERGE GATE: session-held documents in the daemon wiring', () => {
  it('a live session keeps its document past the holder TTL; its expiry releases it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-documents-gate-'))
    const one = agentFile(dir, 'agent-1')
    const two = agentFile(dir, 'agent-2')
    const ttlMs = 300 // shortened from 60 s
    const runtime = new RuntimeService({ networks: new AgentNetworks(),
      settings: { get: (k: string) => (k === 'reviewedAgents' ? [one.agentId, two.agentId] : undefined) },
      providerFactory: () => new MockLLMProvider(),
      agentRuntimeBuilder: new AgentRuntimeBuilder({ networks: new AgentNetworks() }),
      documentHoldTtlMs: ttlMs,
    })
    const installer = { async install() { return {} } }
    const built = createDaemonClientSessions({
      runtime,
      mesh: new EventEmitter(),
      compute: new EventEmitter(),
      approvals: { subscribe: () => () => {}, setAttendedCheck: () => {} },
      trackedDirWatcher: new EventEmitter(),
      eventBus: { subscribe: () => () => {} },
      packages: { mcp: installer, python: installer, adapters: installer, sandbox: installer },
      options: { expiryMs: 500, log: () => {} },
    })
    cleanups.push(() => built.unwire())
    const sessions = built.sessions
    // No routes.clientSessions: the routes serve the registry the composition registered, as in the daemon.
    const server = createDaemonHttpApi(runtime)
    await server.listen({ host: '127.0.0.1', port: 0 })
    cleanups.push(() => server.close())
    const client = new DaemonClient({ baseUrl: `http://127.0.0.1:${(server.server.address() as AddressInfo).port}` })

    const { sessionId } = await client.createClientSession({ client: 'studio', version: 'test' })
    let open = false
    const stream = client.clientSessionEvents(sessionId, { onEvent: () => {}, onState: s => { if (s.state === 'open') open = true } }).start()
    await waitFor(() => open, 5000, 'stream')
    expect(await client.holdClientSessionDocument(sessionId, { filePath: one.filePath })).toMatchObject({ agentId: one.agentId, running: false })
    // A holder that is not a live session (a client that never opened one).
    await runtime.openDocument(two.filePath, { holder: randomUUID() })
    expect(runtime.getAgentOrDocument(two.agentId)).toBeTruthy()

    // Several holder sweeps (every 1 s at this TTL) pass the TTL many times over.
    await new Promise(r => setTimeout(r, 2_600))
    expect(runtime.getAgentOrDocument(one.agentId)).toBeTruthy()
    expect(runtime.getAgentOrDocument(two.agentId)).toBeUndefined()
    expect((await client.request<{ config: { id: string } }>('GET', `/agents/${one.agentId}/config`)).config.id).toBe(one.agentId)

    // The session goes away: its expiry releases the document (not the sweep's TTL).
    stream.close()
    await waitFor(() => !sessions.has(sessionId), 5000, 'session expiry')
    expect(runtime.getAgentOrDocument(one.agentId)).toBeUndefined()
  })

  it('daemon/index.ts builds its client sessions with createDaemonClientSessions and serves its package services', () => {
    const source = readFileSync(join(__dirname, '../src/main/daemon/index.ts'), 'utf-8')
    expect(source).toMatch(/const client = createDaemonClientSessions\(\{\s*runtime,\s*mesh: meshManager,\s*compute: podmanService,\s*approvals: approvalHub,\s*trackedDirWatcher,\s*eventBus,/)
    for (const line of ['mcpPackageService: client.packages.mcp', 'mcpPythonPackageService: client.packages.python', 'adapterPackageService: client.packages.adapters', 'sandboxPackageService: client.packages.sandbox']) {
      expect(source).toContain(line)
    }
  })
})
