import { getDomain } from 'tldts'

// Owner data. This file travels through the existing template VFS and never
// becomes an agent config key or a tool parameter.
export const NETWORK_FILE = 'adf/network-policy.json'
export type NetworkRule = { mode: 'offline' } | { mode: 'allowlist'; domains: string[] }
export type NetworkRules = Record<string, NetworkRule>
export type NetworkEdit = NetworkRule | { mode: 'inherit' }

export function networkLabel(rule?: NetworkRule): string {
  return !rule ? 'Use defaults' : rule.mode === 'offline' ? 'Offline' : 'Allowed sites'
}

function validDomain(host: string): boolean {
  if (host.length > 253 || /\.(?:localhost|local|internal|home|lan)$/.test(host)) return false
  const labels = host.split('.')
  if (labels.length < 2 || !/^[a-z]/.test(labels.at(-1)!)) return false
  if (!labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return false
  try { return new URL('https://' + host).hostname === host } catch { return false }
}

function covers(pattern: string, name: string): boolean {
  return pattern.startsWith('*.') ? name.endsWith(pattern.slice(1)) : name === pattern
}

/** Match a DNS hostname against parsed rules. A wildcard needs at least one additional label. */
export function matchesDomain(host: string, domains: readonly string[]): boolean {
  if (!/^[a-zA-Z0-9.-]+$/.test(host)) return false
  const name = host.toLowerCase()
  return validDomain(name) && domains.some(pattern => covers(pattern, name))
}

export function expandsNetwork(before?: NetworkRule, after?: NetworkRule): boolean {
  if (!before || after?.mode === 'offline') return false
  if (!after || before.mode === 'offline') return true
  return after.domains.some(name => !before.domains.some(pattern => covers(pattern, name)))
}

export function parseNetwork(value: unknown, limit = 100): NetworkRule {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a network policy.')
  const { mode, domains } = value as { mode?: unknown; domains?: unknown }
  if (mode === 'offline' && domains === undefined) return { mode }
  if (mode !== 'allowlist' || !Array.isArray(domains) || !domains.length || domains.length > limit) {
    throw new Error('Choose Offline or enter 1–' + limit + ' domain names.')
  }
  const hosts = domains.map(entry => {
    const host = typeof entry === 'string' ? entry.trim().toLowerCase() : ''
    const wildcard = host.startsWith('*.')
    const base = wildcard ? host.slice(2) : host
    if (!validDomain(base) || (wildcard && (host.length > 253 || !getDomain(base, { allowPrivateDomains: true })))) {
      throw new Error('Use a domain such as api.example.com or *.example.com. Omit URLs, ports, IPs and wildcards on public suffixes.')
    }
    return host
  })
  const names = [...new Set(hosts)].sort()
  const wildcards = names.filter(name => name.startsWith('*.'))
  return { mode, domains: names.filter(name => !wildcards.some(other => other !== name && covers(other, name))) }
}

export function networkEdit(mode: string, text = ''): NetworkEdit {
  if (mode === 'inherit' && !text) return { mode }
  return parseNetwork({ mode, ...(text && { domains: text.trim().split(/[,\s]+/) }) })
}

export const NETWORK_FILE_LIMIT = 1024
/** Holds NETWORK_FILE_LIMIT names of the longest kind. */
export const NETWORK_FILE_MAX_CHARS = 300_000

export function readNetworkFile(text: string | null | undefined): NetworkRule | undefined {
  if (typeof text !== 'string') return
  if (text.length > NETWORK_FILE_MAX_CHARS) return { mode: 'offline' }
  // Intersecting two 100-rule lists can retain narrower names from both.
  // Give protected child files room for composed rules while bounding input.
  try { return parseNetwork(JSON.parse(text), NETWORK_FILE_LIMIT) } catch { return { mode: 'offline' } }
}

export function intersectNetwork(a?: NetworkRule, b?: NetworkRule): NetworkRule | undefined {
  if (!a || !b) return a ?? b
  if (a.mode === 'offline' || b.mode === 'offline') return { mode: 'offline' }
  // Two overlapping exact names or wildcard suffixes always have a narrower
  // member. Keep that member, whichever side of the intersection supplied it.
  const covered = (names: string[], patterns: string[]) => names.filter(name => patterns.some(pattern => covers(pattern, name)))
  const domains = [...new Set([...covered(a.domains, b.domains), ...covered(b.domains, a.domains)])].sort()
  return domains.length ? { mode: 'allowlist', domains } : { mode: 'offline' }
}
