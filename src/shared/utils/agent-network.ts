// Owner data. This file travels through the existing template VFS and never
// becomes an agent config key or a tool parameter.
export const NETWORK_FILE = 'adf/network-policy.json'
export type NetworkRule = { mode: 'offline' } | { mode: 'allowlist'; domains: string[] }
export type NetworkRules = Record<string, NetworkRule>
export type NetworkEdit = NetworkRule | { mode: 'inherit' }

export function networkLabel(rule?: NetworkRule): string {
  return !rule ? 'Use defaults' : rule.mode === 'offline' ? 'Offline' : 'Allowed sites'
}

export function parseNetwork(value: unknown): NetworkRule {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a network policy.')
  const { mode, domains } = value as { mode?: unknown; domains?: unknown }
  if (mode === 'offline' && domains === undefined) return { mode }
  if (mode !== 'allowlist' || !Array.isArray(domains) || !domains.length || domains.length > 100) {
    throw new Error('Choose Offline or enter 1–100 exact domain names.')
  }
  const hosts = domains.map(entry => {
    const host = typeof entry === 'string' ? entry.trim().toLowerCase() : ''
    const labels = host.split('.')
    if (host.length > 253 || labels.length < 2 || labels.some(s => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s))
      || !/^[a-z]/.test(labels.at(-1)!) || /\.(?:localhost|local|internal|home|lan)$/.test(host)
      || new URL('https://' + host).hostname !== host) {
      throw new Error('Use exact domain names such as api.example.com. Omit URLs, ports, IPs and wildcards.')
    }
    return host
  })
  return { mode, domains: [...new Set(hosts)].sort() }
}

export function networkEdit(mode: string, text = ''): NetworkEdit {
  if (mode === 'inherit' && !text) return { mode }
  return parseNetwork({ mode, ...(text && { domains: text.trim().split(/[,\s]+/) }) })
}

export function readNetworkFile(text: string | null): NetworkRule | undefined {
  if (text === null) return
  try { return parseNetwork(JSON.parse(text)) } catch { return { mode: 'offline' } }
}

export function intersectNetwork(a?: NetworkRule, b?: NetworkRule): NetworkRule | undefined {
  if (!a || !b) return a ?? b
  if (a.mode === 'offline' || b.mode === 'offline') return { mode: 'offline' }
  const domains = a.domains.filter(host => b.domains.includes(host))
  return domains.length ? { mode: 'allowlist', domains } : { mode: 'offline' }
}
