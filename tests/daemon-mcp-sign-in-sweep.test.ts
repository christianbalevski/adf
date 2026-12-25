import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FileSettingsStore } from '../src/main/daemon/file-settings-store'
import { sweepMcpSignIns } from '../src/main/daemon/mcp-sign-in-sweep'
import { DaemonAppOAuthStore } from '../src/main/services/mcp-oauth-store'
import type { McpOAuthRecord } from '../src/main/services/mcp-oauth.types'

// The app-wide sign-ins of servers that are not in Settings are removed at the daemon's start.

const SECRET = 'at-SECRET'
const signIn = (updatedAt = 1000): McpOAuthRecord => ({ tokens: { access_token: SECRET, token_type: 'Bearer' }, updatedAt } as McpOAuthRecord)
const servers = (...names: string[]) => JSON.stringify({ mcpServers: names.map((name) => ({ id: name, name, type: 'http' })) })

let logged: string[]
beforeEach(() => {
  logged = []
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logged.push(args.map(String).join(' ')) })
})
afterEach(() => { vi.restoreAllMocks() })

/** A secret store with the sign-ins of `names` and one other secret, and the settings file with `content` (none: no file). */
function setup(content: string | undefined, names: string[]) {
  const path = join(mkdtempSync(join(tmpdir(), 'adf-sign-in-sweep-')), 'adf-settings.json')
  if (content !== undefined) writeFileSync(path, content)
  const secrets = new Map([['owner-mnemonic', 'words'], ['provider-key:old', 'key']])
  const lock = { locked: false }
  const store = new DaemonAppOAuthStore({
    isUnlocked: () => !lock.locked,
    get: (account) => secrets.get(account) ?? null,
    set: (account, value) => { secrets.set(account, value) },
    delete: (account) => { secrets.delete(account) },
  }, 'mcp-oauth-credentials:test')
  store.importBlob(Object.fromEntries(names.map((name) => [name, signIn()])))
  /** A daemon start with the file as it is now; returns what the owner identity's onReady calls. */
  const start = () => {
    const ready: Array<() => void> = []
    const settings = new FileSettingsStore(path)
    sweepMcpSignIns({ store, settings, onReady: (listener) => { ready.push(listener) } })
    return { settings, ready: () => { for (const listener of ready) listener() } }
  }
  return { path, store, secrets, lock, start }
}

describe('removing old app-wide MCP sign-ins at the daemon\'s start', () => {
  it('removes only the sign-ins of servers that are not in Settings, and logs their names only', () => {
    const { store, secrets, start } = setup(servers('notion'), ['notion', 'linear', 'team'])
    start()
    expect(Object.keys(store.exportBlob())).toEqual(['notion'])
    expect(secrets.get('owner-mnemonic')).toBe('words')
    expect(secrets.get('provider-key:old')).toBe('key')
    const removed = logged.filter((line) => line.includes('Removed the stored sign-in'))
    expect(removed.map((line) => /"(.*?)"/.exec(line)![1])).toEqual(['linear', 'team'])
    expect(logged.join('\n')).not.toContain(SECRET)
  })

  it.each([
    { file: 'missing', content: undefined },
    { file: 'empty', content: '' },
    { file: 'damaged', content: '{"mcpServers":[{"name":"notion"}' },
    { file: 'without a server list', content: '{"theme":"dark"}' },
    { file: 'with a server list that is not a list', content: '{"mcpServers":{"notion":{}}}' },
  ])('removes nothing when the settings file is $file', ({ content }) => {
    const { store, start } = setup(content, ['notion', 'linear'])
    start()
    expect(store.listServers()).toEqual(['notion', 'linear'])
  })

  it('an empty server list in the file means that Settings has no server: every sign-in is removed', () => {
    const { store, start } = setup(servers(), ['notion', 'linear'])
    start()
    expect(store.listServers()).toEqual([])
  })

  it('a settings file damaged at the start removes nothing when the store is unlocked later, with the defaults written by then', () => {
    const { path, store, lock, start } = setup('{"mcpServers":[{"name":"notion"}', ['notion'])
    lock.locked = true
    const daemon = start()
    daemon.settings.set('meshEnabled', false)
    expect(JSON.parse(readFileSync(path, 'utf-8')).mcpServers).toEqual([])
    lock.locked = false
    daemon.ready()
    expect(store.listServers()).toEqual(['notion'])
  })

  it('a locked secret store is swept once, when the owner unlocks it', () => {
    const { store, lock, start } = setup(servers('notion'), ['notion', 'linear'])
    lock.locked = true
    const daemon = start()
    daemon.ready()
    lock.locked = false
    expect(store.listServers()).toEqual(['notion', 'linear'])
    daemon.ready()
    expect(store.listServers()).toEqual(['notion'])
    // Not again in this run.
    store.importBlob({ linear: signIn() })
    daemon.ready()
    expect(store.listServers()).toEqual(['notion', 'linear'])
  })

  it('a server signed in from Settings but not saved yet keeps its sign-in while the daemon runs', async () => {
    const { store, lock, start } = setup(servers('notion'), ['notion'])
    const draft = () => store.forServer('draft').save('https://mcp.example.test/mcp', signIn(Date.now()))
    const unlocked = start()
    await draft()
    unlocked.ready()
    expect(store.listServers()).toEqual(['notion', 'draft'])

    // Also when the sweep only runs after that sign-in.
    lock.locked = true
    const locked = start()
    lock.locked = false
    await draft()
    locked.ready()
    expect(store.listServers()).toEqual(['notion', 'draft'])
  })

  it('a secret store that fails does not stop the daemon\'s start', () => {
    const { store, start } = setup(servers('notion'), ['notion', 'linear'])
    vi.spyOn(store, 'writeRecord').mockImplementation(() => { throw new Error('keychain write failed') })
    start()
    expect(logged.join('\n')).toContain('keychain write failed')
  })

  it('daemon/index.ts sweeps after the daemon has claimed its port', () => {
    const source = readFileSync(join(__dirname, '../src/main/daemon/index.ts'), 'utf-8')
    const sweep = source.indexOf('sweepMcpSignIns({ store: ownerIdentity.mcpOAuth, settings, onReady: (listener) => ownerIdentity.onReady(listener) })')
    expect(sweep).toBeGreaterThan(source.indexOf('.then(() => daemon.start())'))
  })
})
