import { afterEach, expect, it, vi } from 'vitest'
import { enteredNetwork, intersectNetwork, matchesDomain, readNetworkFile } from '../../../src/main/services/network-rules'
import { checkConnectTarget, checkFetchTarget, checkLiteralConnectTarget } from '../../../src/main/utils/ssrf-guard'
import { addressCheck } from '../../../src/main/utils/guarded-fetch'
import { AgentNetworks } from '../../../src/main/services/agent-network'
import { SysFetchTool } from '../../../src/main/tools/built-in/sys-fetch.tool'
import type { AdfWorkspace } from '../../../src/main/adf/adf-workspace'

const lookup = vi.hoisted(() => vi.fn(async (_host: string) => [{ address: '8.8.8.8', family: 4 }]))
vi.mock('node:dns/promises', () => ({ lookup }))
afterEach(() => { lookup.mockClear() })

const allow = (...domains: string[]) => enteredNetwork({ mode: 'allowlist', domains })
const guard = { siteRefusal: (host: string) => matchesDomain(host, ['*.example.org']) ? null : 'network limit', allowLocal: true, allowLinkLocal: true }

it('accepts one leading wildcard and requires a registrable base, including private suffixes', () => {
  expect(allow(' *.Example.ORG ', '*.example.org', '*.abc.co.uk', '*.owner.github.io')).toEqual({
    mode: 'allowlist', domains: ['*.abc.co.uk', '*.example.org', '*.owner.github.io'],
  })
  for (const pattern of ['*.com', '*.co.uk', '*.github.io', '*.s3.amazonaws.com', '*.*.example.org', 'a.*.example.org',
    '*abc.example.org', '*.127.0.0.1', '*.0x7f.1', '*.[::1]', '*.-a.org', '*.a..org', '*.example.org.', '*.a.local']) {
    expect(() => allow(pattern), pattern).toThrow()
  }
})

it('a wildcard never reaches the sites of another customer of the same service', () => {
  const amazon = allow('*.amazonaws.com')
  expect(matchesDomain('sts.amazonaws.com', ['*.amazonaws.com'])).toBe(true)
  for (const bucket of ['x.s3.amazonaws.com', 's3.amazonaws.com', 'a.b.s3.amazonaws.com']) expect(matchesDomain(bucket, ['*.amazonaws.com']), bucket).toBe(false)
  expect(matchesDomain('x.s3.amazonaws.com', ['x.s3.amazonaws.com'])).toBe(true)
  // Kept beside the wildcard, and not granted by it to a child.
  expect(allow('*.amazonaws.com', 'x.s3.amazonaws.com')).toEqual({ mode: 'allowlist', domains: ['*.amazonaws.com', 'x.s3.amazonaws.com'] })
  expect(intersectNetwork(amazon, allow('x.s3.amazonaws.com'))).toEqual({ mode: 'offline' })
})

it('a saved rule stays as it is when its wildcard becomes a public suffix, and then matches nothing', () => {
  const stored = { mode: 'allowlist', domains: ['*.github.io', 'example.org'] }
  expect(() => allow('*.github.io')).toThrow(/many owners/)
  expect(readNetworkFile(JSON.stringify(stored))).toEqual(stored)
  expect(new AgentNetworks(() => ({ networks: { a: stored } })).get('a')).toEqual(stored)
  expect(matchesDomain('anyone.github.io', stored.domains)).toBe(false)
  expect(matchesDomain('example.org', stored.domains)).toBe(true)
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
    expect(await checkFetchTarget(url, guard)).toMatch(/network limit/)
  }
  for (const url of ['ws://a.example.org', 'https://a.example.org', 'wss://user@a.example.org', 'wss://a.example.org:8443',
    'wss://a.example.org/#fragment', 'wss://example.org', 'wss://a..example.org']) {
    expect(checkLiteralConnectTarget(url, guard)).toMatch(/network limit/)
    expect(await checkConnectTarget(url, guard)).toMatch(/network limit/)
  }
  expect(lookup).not.toHaveBeenCalled()
  expect(await checkFetchTarget('https://a.b.example.org', guard)).toBeNull()
  const ws = 'wss://a.example.org:443/socket'
  expect(checkLiteralConnectTarget(ws, guard)).toBeUndefined()
  expect(await checkConnectTarget(ws, guard)).toBeNull()
  expect(await addressCheck(new URL(ws), guard, 'connect')('192.168.0.1')).toMatch(/not public/)
})

it('rejects mixed public and private answers in sys_fetch even on a matching subdomain', async () => {
  lookup.mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }])
  const workspace = { getAgentConfig: () => ({ id: 'a' }) } as AdfWorkspace
  const result = await new SysFetchTool(new AgentNetworks(() => ({ networks: { a: allow('*.example.org') } }))).execute({ url: 'https://public.example.org' }, workspace)
  expect(lookup).toHaveBeenCalledOnce()
  expect(result.isError).toBe(true)
  expect(result.content).toMatch(/not public/)
})

it('preserves both sides of a large intersection when inherited by a child', () => {
  const names = (base: string) => Array.from({ length: 99 }, (_, i) => i + '.' + base)
  const child = intersectNetwork(allow('*.example.org', ...names('example.net')), allow('*.example.net', ...names('example.org')))
  expect(child).toEqual({ mode: 'allowlist', domains: [...names('example.org'), ...names('example.net')].sort() })
  expect(readNetworkFile(JSON.stringify(child))).toEqual(child)
  expect(() => allow(...(child as { domains: string[] }).domains)).toThrow(/1 to 100/)
})
