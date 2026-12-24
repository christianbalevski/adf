import { afterEach, expect, it, vi } from 'vitest'
import { expandsNetwork, intersectNetwork, matchesDomain, parseNetwork, readNetworkFile } from '../../../src/shared/utils/agent-network'
import { checkConnectTarget, checkFetchTarget, checkLiteralConnectTarget } from '../../../src/main/utils/ssrf-guard'
import { addressCheck } from '../../../src/main/utils/guarded-fetch'
import { loadNetworks } from '../../../src/main/services/agent-network'
import { SysFetchTool } from '../../../src/main/tools/built-in/sys-fetch.tool'
import type { AdfWorkspace } from '../../../src/main/adf/adf-workspace'

const lookup = vi.hoisted(() => vi.fn(async (_host: string) => [{ address: '8.8.8.8', family: 4 }]))
vi.mock('node:dns/promises', () => ({ lookup }))
afterEach(() => {
  lookup.mockClear()
  loadNetworks({})
})

const allow = (...domains: string[]) => parseNetwork({ mode: 'allowlist', domains })
const guard = { allowedDomains: ['*.example.org'], allowLocal: true, allowLinkLocal: true }

it('accepts one leading wildcard and requires a registrable base, including private suffixes', () => {
  expect(allow(' *.Example.ORG ', '*.example.org', '*.abc.co.uk', '*.owner.github.io')).toEqual({
    mode: 'allowlist', domains: ['*.abc.co.uk', '*.example.org', '*.owner.github.io'],
  })
  for (const pattern of ['*.com', '*.co.uk', '*.github.io', '*.s3.amazonaws.com', '*.*.example.org', 'a.*.example.org',
    '*abc.example.org', '*.127.0.0.1', '*.0x7f.1', '*.[::1]', '*.-a.org', '*.a..org', '*.example.org.', '*.a.local']) {
    expect(() => allow(pattern), pattern).toThrow()
  }
})

it('canonicalizes redundant names and distinguishes narrowing from granting new sites', () => {
  const all = allow('*.example.org')
  expect(allow('*.dev.example.org', '*.example.org', 'app.example.org')).toEqual(all)
  expect(expandsNetwork(all, allow('app.example.org', '*.dev.example.org'))).toBe(false)
  expect(expandsNetwork(all, allow('example.org'))).toBe(true)
  expect(expandsNetwork(allow('app.example.org'), all)).toBe(true)
})

it('matches entire nested subdomains only and rejects malformed host input', () => {
  const patterns = ['*.example.org', 'other.org']
  for (const host of ['A.EXAMPLE.ORG', 'one.two.example.org', 'other.org']) expect(matchesDomain(host, patterns)).toBe(true)
  for (const host of ['example.org', '.example.org', 'myexample.org', 'example.org.invalid', 'a.other.org',
    'a..example.org', '-x.example.org', 'a-.example.org', '*.example.org', 'a/b.example.org', 'x@a.example.org',
    'x\n.example.org', 'a.example.org.', 'a.example.org:443', 'a'.repeat(64) + '.example.org']) {
    expect(matchesDomain(host, patterns), host).toBe(false)
  }
})

it('intersects patterns symmetrically without granting an apex or widening narrower entries', () => {
  const a = allow('*.example.org', 'api.other.org', '*.same.org')
  const b = allow('example.org', '*.dev.example.org', 'prod.example.org', '*.other.org', '*.same.org')
  const expected = allow('*.dev.example.org', 'prod.example.org', 'api.other.org', '*.same.org')
  expect(intersectNetwork(a, b)).toEqual(expected)
  expect(intersectNetwork(b, a)).toEqual(expected)
  expect(intersectNetwork(a, allow('example.org', '*.api.other.org'))).toEqual({ mode: 'offline' })
})

it('checks HTTPS and WSS names before DNS, then checks public addresses again on connect', async () => {
  for (const url of ['https://example.org', 'https://foo.example.org.evil.org', 'http://a.example.org', 'https://a.example.org:8443']) {
    expect(await checkFetchTarget(url, guard)).toMatch(/Network policy/)
  }
  for (const url of ['ws://a.example.org', 'https://a.example.org', 'wss://user@a.example.org', 'wss://a.example.org:8443',
    'wss://a.example.org/#fragment', 'wss://example.org', 'wss://a..example.org']) {
    expect(checkLiteralConnectTarget(url, guard)).toMatch(/Network policy/)
    expect(await checkConnectTarget(url, guard)).toMatch(/Network policy/)
  }
  expect(lookup).not.toHaveBeenCalled()
  expect(await checkFetchTarget('https://a.b.example.org', guard)).toBeNull()
  const ws = 'wss://a.example.org:443/socket'
  expect(checkLiteralConnectTarget(ws, guard)).toBeUndefined()
  expect(await checkConnectTarget(ws, guard)).toBeNull()
  expect(await addressCheck(new URL(ws), guard, 'connect')('192.168.0.1')).toMatch(/public addresses/)
})

it('rejects mixed public and private answers in sys_fetch even on a matching subdomain', async () => {
  loadNetworks({ networks: { a: allow('*.example.org') } })
  lookup.mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }])
  const workspace = { getAgentConfig: () => ({ id: 'a' }) } as AdfWorkspace
  const result = await new SysFetchTool().execute({ url: 'https://public.example.org' }, workspace)
  expect(lookup).toHaveBeenCalledOnce()
  expect(result.isError).toBe(true)
  expect(result.content).toMatch(/public addresses/)
})

it('preserves both sides of a large intersection when inherited by a child', () => {
  const names = (base: string) => Array.from({ length: 99 }, (_, i) => i + '.' + base)
  const child = intersectNetwork(allow('*.example.org', ...names('example.net')), allow('*.example.net', ...names('example.org')))
  expect(child).toEqual({ mode: 'allowlist', domains: [...names('example.org'), ...names('example.net')].sort() })
  expect(readNetworkFile(JSON.stringify(child))).toEqual(child)
  expect(() => parseNetwork(child)).toThrow(/100/)
})
