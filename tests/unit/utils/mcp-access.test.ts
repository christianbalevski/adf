/** What an agent supplies to an MCP server of the settings, and when that needs the owner. */
import { describe, expect, it } from 'vitest'
import { resolveMcpEnvVars } from '../../../src/main/services/mcp-spawn-utils'
import { accessContent, accessCovers, accessProblem, accessState, agentVariables, describeAccess, needsAccess, readOnce, serverUse } from '../../../src/main/services/mcp-access'
import { McpAccessGrants } from '../../../src/main/services/mcp-access-grants'
import { REVOKED_BY_OWNER } from '../../../src/shared/utils/approval-text'
import type { McpServerRegistration } from '../../../src/shared/types/ipc.types'

const reg = (over: Partial<McpServerRegistration> = {}): McpServerRegistration => ({ id: 'r', name: 'tracker', type: 'npm', npmPackage: 'tracker-mcp', ...over })
const TOKEN = [{ key: 'TRACKER_TOKEN', value: 'owner-token' }]

describe('the variables an agent supplies', () => {
  it('are those the server gets from it: not a file value that the settings replace', () => {
    expect(agentVariables(reg({ env: TOKEN }), { TRACKER_TOKEN: 'x', TRACKER_API_URL: 'https://a.example' }, {}))
      .toEqual([{ name: 'TRACKER_API_URL', value: 'https://a.example' }])
  })
  it('say when one replaces a value of the settings, also in another case', () => {
    const env = [{ key: 'READ_ONLY', value: '1' }]
    expect(agentVariables(reg({ env }), {}, { READ_ONLY: '0' })).toEqual([{ name: 'READ_ONLY', value: '0', stored: true, replaces: true }])
    expect(agentVariables(reg({ env }), { read_only: '0' }, {})).toEqual([{ name: 'read_only', value: '0', replaces: true }])
  })
  it('count for a key the settings list without a value', () => {
    expect(agentVariables(reg({ env: [{ key: 'TRACKER_API_URL', value: '' }] }), { TRACKER_API_URL: 'x' }, {})).toHaveLength(1)
  })
  it('do not include the keys the owner stores per agent, only others', () => {
    const perAgent = reg({ credentialStorage: 'agent', env: [{ key: 'TRACKER_TOKEN', value: '' }] })
    expect(agentVariables(perAgent, {}, { TRACKER_TOKEN: 'mine', OTHER: 'x' }).map(v => v.name)).toEqual(['OTHER'])
    // An address of the settings: a key of the agent cannot say where the owner's values go.
    for (const over of [{ env: [{ key: 'TRACKER_TOKEN', value: '' }, { key: 'TEAM', value: 'mine' }] }, { headers: [{ key: 'X-Team', value: 'a' }] }]) {
      const remote = reg({ env: [{ key: 'TRACKER_TOKEN', value: '' }], ...over, credentialStorage: 'agent', type: 'http', url: 'https://x.example' })
      expect(agentVariables(remote, {}, { TRACKER_TOKEN: 'mine', OTHER: 'x' }).map(v => v.name)).toEqual(['OTHER'])
    }
  })
  it('have one content whatever their order, and another one for another name, value or replacement', () => {
    const of = (file: Record<string, string>, env = TOKEN) => accessContent(agentVariables(reg({ env }), file, {}))
    expect(of({ A: '1', B: '2' })).toBe(of({ B: '2', A: '1' }))
    expect(new Set([of({}), of({ A: '1' }), of({ A: '2' }), of({ B: '1' }), of({ a: '1' }), of({ a: '1' }, [{ key: 'A', value: '2' }])]).size).toBe(6)
  })
})

describe('a server needs the owner', () => {
  it.each([
    ['on the host', reg(), true, true],
    ['with a value', reg({ env: TOKEN }), false, true],
    ['with a private argument', reg({ args: ['--token=x'] }), false, true],
    ['not with harmless arguments', reg({ args: ['-y', 'tracker-mcp', '--headless'] }), false, false],
    ['with a credential file', reg({ credentialFiles: [{ path: '~/.x' }] }), false, true],
    ['with a sign-in', reg({ auth: true }), false, true],
    ['not in a container with nothing of the owner', reg({ env: [{ key: 'X', value: '' }] }), false, false],
    ['with a remote token', reg({ type: 'http', url: 'https://x.example', bearerTokenEnvVar: 'TRACKER_TOKEN', env: TOKEN }), false, true],
    ['with a remote header', reg({ type: 'http', url: 'https://x.example', headers: [{ key: 'X-Team', value: 'a' }] }), false, true],
    ['not with a remote header that is not sent', reg({ type: 'http', url: 'https://x.example', headers: [{ key: 'X-Api-Key', value: 'a' }] }), false, false],
    ['with a remote sign-in', reg({ type: 'http', url: 'https://x.example', oauth: true }), false, true],
    ['with a key in a remote address', reg({ type: 'http', url: 'https://x.example/mcp?key=k1' }), false, true],
    ['with a user in a remote address', reg({ type: 'http', url: 'https://me:k1@x.example/mcp' }), false, true],
    ['not when it is remote with nothing of the owner', reg({ type: 'http', url: 'https://x.example', bearerTokenEnvVar: 'TRACKER_TOKEN' }), false, false],
  ])('%s', (_name, registration, onHost, needed) => { expect(needsAccess(registration, onHost)).toBe(needed) })
})

describe('the state of a use', () => {
  const agent = { agentId: 'a', filePath: '/a.adf' }
  const use = (args: string[], onHost = false) => {
    const none = { has: () => false, read: () => null }
    return serverUse({ name: 'tracker', transport: 'stdio' }, reg({ args }), onHost, {}, {}, none)
  }
  const store = () => {
    const data: Record<string, unknown> = {}
    return McpAccessGrants.for({ get: key => data[key], set: (key, value) => { data[key] = value } })
  }
  const [harmless, secret] = [use(['--headless']), use(['--token=x'])]

  it('is revoked also where no approval is needed, until the owner allows it', () => {
    const grants = store()
    expect(accessState(harmless, grants, agent)).toBe('not_needed')
    grants.revoke(agent, 'tracker')
    expect(accessState(harmless, grants, agent)).toBe('revoked')
    expect(accessProblem(harmless, grants, agent)).toContain(REVOKED_BY_OWNER)
    grants.allow(agent, harmless)
    expect(accessState(harmless, grants, agent)).toBe('not_needed')
    expect(accessProblem(harmless, grants, agent)).toBeNull()
  })
  it('without grants is not needed or off', () => {
    expect([accessState(harmless, null, agent), accessState(secret, null, agent)]).toEqual(['not_needed', 'off'])
  })
  it('asks again when harmless arguments become private, and keeps an approval that covers arguments', () => {
    const grants = store()
    grants.allow(agent, use(['--headless'], true))
    expect(accessState(use(['--read-only'], true), grants, agent)).toBe('allowed')
    expect(accessState(use(['--token=x'], true), grants, agent)).toBe('changed')
    grants.allow(agent, secret)
    expect(accessState(use(['--token=y']), grants, agent)).toBe('allowed')
  })
  it('says what the arguments can contain, not the arguments', () => {
    const shown = JSON.stringify(secret.details)
    expect(shown).toContain('your arguments, which can contain a key, an address or a path')
    expect(shown).not.toContain('--token')
  })
})

it('what the owner reads has every variable, warns, hides secrets and writes out invisible characters', () => {
  const env = [...TOKEN, { key: 'READ_ONLY', value: '1' }]
  const variables = agentVariables(reg({ env }), { TRACKER_API_URL: 'https://a\u202e.example' }, { READ_ONLY: '0', DATABASE_URL: 's3cret' })
  const text = describeAccess({ name: 'tracker', transport: 'stdio' }, reg({ env }), true, variables, ['LOCKED']).map(d => `${d.label}: ${d.value}`)
  expect(text).toEqual(expect.arrayContaining([
    'Runs: on this computer, with your permissions',
    'Uses: your values for TRACKER_TOKEN, READ_ONLY',
    'The agent sets: TRACKER_API_URL=https://a\\u{202e}.example',
    'The agent sets (stored in its identity): DATABASE_URL (value hidden)',
    'The agent sets (stored in its identity): LOCKED (value not readable now)',
    "Warning: The agent's READ_ONLY is used instead of yours",
  ]))
  expect(text.join()).not.toMatch(/s3cret|owner-token/)
})

it('says where a remote server is and what it uses, not where it runs', () => {
  const remote = reg({ type: 'http', url: 'https://x.example/mcp', bearerTokenEnvVar: 'TRACKER_TOKEN', env: TOKEN })
  const lines = (r: McpServerRegistration) => describeAccess({ name: 'tracker', transport: 'http' }, r, false, []).map(d => `${d.label}: ${d.value}`)
  expect(lines(remote)).toEqual(['Server: tracker, from your settings', 'Connects to: https://x.example/mcp, from your settings', 'Uses: your token'])
  expect(lines({ ...remote, env: [], oauth: true })).toContain('Uses: your sign-in, if you have signed in')
})

it('hides a value from the agent file whose name looks like a secret', () => {
  const lines = describeAccess({ name: 'tracker', transport: 'stdio' }, reg(), false, agentVariables(reg(), { API_SECRET: 'abc', MODE: 'x' }, {})).map(d => d.value)
  expect(lines).toEqual(expect.arrayContaining(['API_SECRET (value hidden)', 'MODE=x']))
  expect(lines.join()).not.toContain('abc')
})

it('never shows what can hold a key in a remote address, and compares it by name', () => {
  const at = (url: string) => reg({ id: 'r', type: 'http', url })
  for (const url of ['https://x.example/mcp?key=k1', 'https://me:k1@x.example/mcp']) {
    const shown = describeAccess({ name: 'tracker', transport: 'http' }, at(url), false, []).map(d => d.value)
    expect(shown).toEqual(expect.arrayContaining(['https://x.example/mcp (the rest is hidden), from your settings', 'your address, which can contain a key']))
    expect(JSON.stringify([shown, accessCovers(at(url), false)])).not.toContain('k1')
  }
  expect(accessCovers(at('https://x.example/mcp?key=k2'), false)).toEqual(accessCovers(at('https://x.example/mcp?key=k1'), false))
  expect(accessCovers(at('https://x.example/mcp?key=k1&more=1'), false)).not.toEqual(accessCovers(at('https://x.example/mcp?key=k1'), false))
})

it.each([['remote', 'oauth'], ['remote', 'file:token.json'], ['a:b', 'oauth']])('server %s: its runtime data %s is no variable', (name, key) => {
  expect(resolveMcpEnvVars({ name, transport: 'http', env_keys: [key, 'TOKEN'] }, () => 'v')).toEqual({ TOKEN: 'v' })
})

it('what was read once stays, whatever is stored later', () => {
  const rows = new Map([['a', '1']])
  const once = readOnce({ has: p => rows.has(p), read: p => rows.get(p) ?? null })
  expect([once.read('a'), once.has('b')]).toEqual(['1', false])
  rows.set('a', '2').set('b', '2')
  expect([once.read('a'), once.has('b'), once.read('b')]).toEqual(['1', false, null])
})
