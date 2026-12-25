/** What an agent supplies to an MCP server of the settings, and when that needs the owner. */
import { describe, expect, it } from 'vitest'
import { accessContent, agentVariables, describeAccess, needsAccess } from '../../../src/main/services/mcp-access'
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
    ['with an argument', reg({ args: ['--token=x'] }), false, true],
    ['with a credential file', reg({ credentialFiles: [{ path: '~/.x' }] }), false, true],
    ['with a sign-in', reg({ auth: true }), false, true],
    ['not in a container with nothing of the owner', reg({ env: [{ key: 'X', value: '' }] }), false, false],
    ['with a remote token', reg({ type: 'http', url: 'https://x.example', bearerTokenEnvVar: 'TRACKER_TOKEN', env: TOKEN }), false, true],
    ['with a remote header', reg({ type: 'http', url: 'https://x.example', headers: [{ key: 'X-Team', value: 'a' }] }), false, true],
    ['with a remote sign-in', reg({ type: 'http', url: 'https://x.example', oauth: true }), false, true],
    ['not when it is remote with nothing of the owner', reg({ type: 'http', url: 'https://x.example', bearerTokenEnvVar: 'TRACKER_TOKEN' }), false, false],
  ])('%s', (_name, registration, onHost, needed) => { expect(needsAccess(registration, onHost)).toBe(needed) })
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
  expect(lines({ ...remote, env: [], oauth: true })).toContain('Uses: your sign-in')
})

it('hides a value from the agent file whose name looks like a secret', () => {
  const lines = describeAccess({ name: 'tracker', transport: 'stdio' }, reg(), false, agentVariables(reg(), { API_SECRET: 'abc', MODE: 'x' }, {})).map(d => d.value)
  expect(lines).toEqual(expect.arrayContaining(['API_SECRET (value hidden)', 'MODE=x']))
  expect(lines.join()).not.toContain('abc')
})
