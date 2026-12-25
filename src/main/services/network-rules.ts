import { getDomain } from 'tldts'
import type { NetworkRule, NetworkRules } from '../../shared/utils/agent-network'
import { InvalidSettingError } from '../../shared/utils/settings-migrations'

/**
 * How a network limit is written, read, combined and matched. Only the daemon
 * uses this: it holds the list of public suffixes, and clients show its errors.
 */

/** Sites in one rule that the owner enters. */
const SITES = 100
/** Sites in a file: a child can keep names from two rules. */
export const NETWORK_FILE_SITES = 1024
/** Holds NETWORK_FILE_SITES names of the longest kind. */
export const NETWORK_FILE_MAX_CHARS = 300_000

function validDomain(host: string): boolean {
  if (host.length > 253 || /\.(?:localhost|local|internal|home|lan)$/.test(host)) return false
  const labels = host.split('.')
  if (labels.length < 2 || !/^[a-z]/.test(labels.at(-1)!)) return false
  if (!labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return false
  try { return new URL('https://' + host).hostname === host } catch { return false }
}

/** The name somebody registered. bucket.s3.amazonaws.com is one, under a suffix that Amazon shares out. */
const registered = (host: string) => getDomain(host, { allowPrivateDomains: true })

/** Whether everything `name` stands for, a site or a wildcard, falls under `pattern`.
 * A wildcard covers subdomains of its own registered name, never those of another customer. */
function covers(pattern: string, name: string): boolean {
  if (pattern === name) return true
  if (!pattern.startsWith('*.') || !name.endsWith(pattern.slice(1))) return false
  const owner = registered(pattern.slice(2))
  return owner !== null && owner === registered(name.replace(/^\*\./, ''))
}

/** Match a DNS hostname against the sites of a rule. A wildcard needs at least one additional label. */
export function matchesDomain(host: string, domains: readonly string[]): boolean {
  if (!/^[a-zA-Z0-9.-]+$/.test(host)) return false
  const name = host.toLowerCase()
  return validDomain(name) && domains.some(pattern => covers(pattern, name))
}

/** Read a rule by its form alone. A saved rule stays valid when the list of public suffixes changes. */
export function parseNetwork(value: unknown, limit = SITES): NetworkRule {
  const { mode, domains } = (value && typeof value === 'object' ? value : {}) as { mode?: unknown; domains?: unknown }
  if (mode === 'offline' && domains === undefined) return { mode }
  if (mode !== 'allowlist') throw new Error('Choose No limit, Allowed sites or Offline.')
  if (!Array.isArray(domains) || !domains.length || domains.length > limit) throw new Error(`Enter 1 to ${limit} allowed sites.`)
  const sites = domains.map(entry => {
    const site = typeof entry === 'string' ? entry.trim().toLowerCase() : ''
    if (site.length > 253 || !validDomain(site.replace(/^\*\./, ''))) {
      throw new Error(`"${String(entry).slice(0, 100)}" is not a site. Use a name such as example.com or *.example.com, without https://, a port or an IP address.`)
    }
    return site
  })
  return { mode, domains: [...new Set(sites)].sort() }
}

/** What the owner enters. A new wildcard also has to stand for one owner's sites. */
export function enteredNetwork(value: unknown): NetworkRule {
  const rule = parseNetwork(value)
  const shared = rule.mode === 'allowlist' && rule.domains.find(site => site.startsWith('*.') && !registered(site.slice(2)))
  if (shared) throw new Error(`"${shared}" covers sites of many owners. Name the site you need, for example name${shared.slice(1)}.`)
  return rule
}

/** What a broken limit counts as. */
export const UNREADABLE: NetworkRule = { mode: 'offline', unreadable: true }

/** The rule in an agent file (NETWORK_FILE's text). A broken one is Offline, never no limit. */
export function readNetworkFile(text: string | null | undefined): NetworkRule | undefined {
  if (typeof text !== 'string') return
  if (text.length > NETWORK_FILE_MAX_CHARS) return UNREADABLE
  try { return parseNetwork(JSON.parse(text), NETWORK_FILE_SITES) } catch { return UNREADABLE }
}

export function intersectNetwork(a?: NetworkRule, b?: NetworkRule): NetworkRule | undefined {
  if (!a || !b) return a ?? b
  if (a.mode === 'offline' || b.mode === 'offline') return { mode: 'offline' }
  // Two sites or wildcards that overlap always have a narrower one. Keep that, whichever side it is from.
  const covered = (names: string[], patterns: string[]) => names.filter(name => patterns.some(pattern => covers(pattern, name)))
  const domains = [...new Set([...covered(a.domains, b.domains), ...covered(b.domains, a.domains)])].sort()
  return domains.length ? { mode: 'allowlist', domains } : { mode: 'offline' }
}

/**
 * A write of the compute settings with its `networkEdit` applied to the stored
 * limits. The limits themselves are never taken from a client, so an old copy
 * of the settings cannot erase another agent's.
 */
export function applyNetworkEdit(current: unknown, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const { networkEdit, networks: _copy, ...other } = value as Record<string, unknown>
  if (networkEdit === undefined) return other
  const { agentId, rule } = (networkEdit ?? {}) as { agentId?: unknown; rule?: { mode?: unknown } }
  if (typeof agentId !== 'string' || !agentId.trim() || Object.hasOwn(Object.prototype, agentId)) {
    throw new InvalidSettingError('Choose an agent ID.')
  }
  const stored = (current as { networks?: unknown } | null | undefined)?.networks
  if (stored !== undefined && (!stored || typeof stored !== 'object' || Array.isArray(stored))) {
    throw new InvalidSettingError('compute.networks in the settings file is broken, so every agent is Offline. Repair or remove it there first.')
  }
  const networks = { ...stored } as NetworkRules
  if (rule?.mode === 'inherit') delete networks[agentId]
  else if (rule?.mode === 'unlimited') networks[agentId] = { mode: 'unlimited' }
  else {
    try { networks[agentId] = enteredNetwork(rule) }
    catch (error) { throw new InvalidSettingError((error as Error).message) }
  }
  return { ...other, networks }
}
