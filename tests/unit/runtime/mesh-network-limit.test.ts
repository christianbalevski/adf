import { mkdtempSync, rmSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createHeadlessAgent, MockLLMProvider } from '../../../src/main/runtime/headless'
import { MeshManager } from '../../../src/main/runtime/mesh-manager'
import { AgentNetworks } from '../../../src/main/services/agent-network'

const lookup = vi.hoisted(() => vi.fn(async (_host: string) => [{ address: '10.0.0.1', family: 4 }]))
vi.mock('node:dns/promises', () => ({ lookup }))

const cleanups: Array<() => void> = []
afterEach(() => { for (const clean of cleanups.splice(0)) clean() })

/** Two agents of one runtime, and an HTTP server of someone else. */
async function setup(rule?: unknown) {
  const posts: string[] = []
  const site = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => { posts.push(body); res.setHeader('Content-Type', 'application/json'); res.end('{"message_id":"their-answer"}') })
  }).listen(0, '127.0.0.1')
  await once(site, 'listening')
  const dir = mkdtempSync(join(tmpdir(), 'adf-mesh-limit-'))
  const networks = new AgentNetworks()
  const mesh = new MeshManager([dir], networks)
  mesh.enableMesh()
  const agents = ['sender', 'friend'].map(handle => {
    const filePath = join(dir, handle + '.adf')
    const agent = createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: handle, provider: new MockLLMProvider(),
      createOptions: { handle, messaging: { mode: 'proactive', visibility: 'localhost', receive: true } as never } })
    mesh.registerServableAgent(filePath, agent.workspace.getAgentConfig(), agent.registry, agent.workspace, agent.executor)
    cleanups.push(() => { mesh.unregisterAgent(filePath); agent.dispose() })
    return { filePath, ...agent }
  })
  cleanups.push(() => { site.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) })
  const [sender, friend] = agents
  if (rule) networks.bind(sender.workspace.getAgentConfig().id, JSON.stringify(rule))
  sender.workspace.writeFile('secret.txt', 'secret')
  const send = (address: string, to = 'did:key:zSomeoneElse') => mesh.sendMessage(sender.filePath, to, address, 'text', undefined, undefined, undefined, ['secret.txt'])
  return { posts, send, sender, friend, url: `http://127.0.0.1:${(site.address() as { port: number }).port}/inbox` }
}

it('an agent without a limit sends to any address', async () => {
  const { posts, send, url } = await setup()
  expect(await send(url)).toMatchObject({ success: true, messageId: 'their-answer' })
  expect(posts).toHaveLength(1)
})

it.each([{ mode: 'offline' }, { mode: 'allowlist', domains: ['allowed.org'] }])('a message leaves the runtime only within the sender’s limit: %o', async rule => {
  const { posts, send, sender, url } = await setup(rule)
  expect(await send(url)).toMatchObject({ success: false, error: expect.stringContaining('Its owner can change the limit in Settings → Compute → Agents.') })
  expect(await send('https://other.org/inbox')).toMatchObject({ success: false, error: expect.stringContaining('network limit') })
  expect(lookup).not.toHaveBeenCalled()
  expect(posts).toEqual([])
  expect(sender.workspace.getOutbox().every(m => m.status === 'failed')).toBe(true)
  // An allowed site is looked up, and its address is checked again.
  const allowed = await send('https://allowed.org/inbox')
  expect(lookup).toHaveBeenCalledTimes(rule.mode === 'offline' ? 0 : 1)
  expect(allowed.error).toContain(rule.mode === 'offline' ? 'network limit' : 'not public. Its owner can change the limit')
  lookup.mockClear()
})

it('delivery to an agent of the same runtime stays allowed', async () => {
  const { send, friend } = await setup({ mode: 'offline' })
  expect(await send('http://127.0.0.1:7295/agents/friend/inbox', friend.workspace.getDid()!)).toMatchObject({ success: true })
  expect(friend.workspace.getInbox()).toHaveLength(1)
  expect(friend.workspace.readFile('imported/sender/secret.txt')).toBe('secret')
})
