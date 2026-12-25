// A server that connects and then exits: its restarts are counted over the
// successful reconnects, so it stops after three instead of running forever.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => {
  class MockClient {
    static instances: MockClient[] = []
    onclose: (() => void) | undefined
    constructor() { MockClient.instances.push(this) }
    async connect(): Promise<void> {}
    async listTools() { return { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] } }
    getServerVersion() { return undefined }
    async close(): Promise<void> {}
    async ping(): Promise<void> {}
  }
  return { MockClient }
})

vi.mock('../../../src/main/services/mcp-sdk', async (original) => ({
  ...await original<typeof import('../../../src/main/services/mcp-sdk')>(),
  mcpClient: () => ({ Client: h.MockClient }),
}))

import { McpClientManager } from '../../../src/main/services/mcp-client-manager'

const transport = () => ({ async start() {}, async send() {}, async close() {} })
const connect = (manager: McpClientManager) =>
  manager.connect({ name: 's', transport: 'stdio', command: 'noop' }, { externalTransport: transport() })
const starts = () => h.MockClient.instances.length
const crash = () => h.MockClient.instances.at(-1)!.onclose?.()

let manager: McpClientManager
let discovered: ReturnType<typeof vi.fn>

beforeEach(async () => {
  vi.useFakeTimers()
  h.MockClient.instances.length = 0
  manager = new McpClientManager()
  discovered = vi.fn()
  manager.on('tools-discovered', discovered)
  await connect(manager)
})

afterEach(async () => {
  await manager.disconnectAll()
  vi.useRealTimers()
})

/** Crash each connection `upMs` after it opened, for `minutes`. */
async function crashAfter(upMs: number, minutes: number): Promise<void> {
  for (let elapsed = 0; elapsed < minutes * 60_000; elapsed += upMs) {
    await vi.advanceTimersByTimeAsync(upMs)
    if (manager.isConnected('s')) crash()
  }
}

describe('McpClientManager crash loop', () => {
  it('gives up after three restarts, with the backoff growing', async () => {
    const at: number[] = []
    const began = Date.now()
    manager.on('status-changed', (_name, status) => { if (status === 'connected') at.push(Date.now() - began) })
    crash()
    await crashAfter(100, 5)
    expect(starts()).toBe(4)
    expect(at.map(ms => Math.round(ms / 1000))).toEqual([2, 6, 14])
    expect(manager.getServerState('s')).toMatchObject({ status: 'error', restartCount: 3, error: expect.stringContaining('after 3 restarts') })
  })

  it('announces the tools of a restart once', async () => {
    crash()
    await vi.advanceTimersByTimeAsync(2000)
    expect(starts()).toBe(2)
    expect(discovered).toHaveBeenCalledTimes(2)
  })

  it('forgives the restarts once the server has stayed connected for a minute', async () => {
    crash()
    await vi.advanceTimersByTimeAsync(2000 + 59_000)
    expect(manager.getServerState('s')?.restartCount).toBe(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(manager.getServerState('s')?.restartCount).toBe(0)
  })

  it('a time connected before a crash does not count for the next connection', async () => {
    crash()
    await vi.advanceTimersByTimeAsync(2000 + 50_000)
    crash()
    await vi.advanceTimersByTimeAsync(4000 + 20_000)
    expect(manager.getServerState('s')).toMatchObject({ status: 'connected', restartCount: 2 })
  })

  it('a new connect (manual retry, edited config) starts with a fresh count', async () => {
    crash()
    await crashAfter(100, 1)
    expect(starts()).toBe(4)
    await connect(manager)
    expect(manager.getServerState('s')).toMatchObject({ status: 'connected', restartCount: 0 })
    crash()
    await vi.advanceTimersByTimeAsync(2000)
    expect(manager.getServerState('s')).toMatchObject({ status: 'connected', restartCount: 1 })
  })

  it('leaves no timer behind after a disconnect', async () => {
    crash()
    await vi.advanceTimersByTimeAsync(2000)
    await manager.disconnect('s')
    expect(vi.getTimerCount()).toBe(0)
  })
})
