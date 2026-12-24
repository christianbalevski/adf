import { createHash } from 'node:crypto'
import { intersectNetwork, NETWORK_FILE, parseNetwork, readNetworkFile, type NetworkRule } from '../../shared/utils/agent-network'

const owner = new Map<string, NetworkRule>()
const inherited = new Map<string, NetworkRule>()
let invalid = false

// Like other compute placement decisions these are fixed at runtime startup.
// Never repair a broken restriction by silently giving the agent network access.
export function savedNetwork(value: unknown): NetworkRule {
  try { return parseNetwork(value) } catch { return { mode: 'offline' } }
}

export function loadNetworks(compute: unknown) {
  owner.clear()
  inherited.clear()
  const rules = (compute as { networks?: unknown } | null)?.networks
  invalid = rules !== undefined && (!rules || typeof rules !== 'object' || Array.isArray(rules))
  if (!invalid && rules) {
    for (const [id, rule] of Object.entries(rules)) owner.set(id, savedNetwork(rule))
  }
}

// A second document with the same ID must never relax the first one's rule.
export function bindNetwork(id: string, workspace: { readFile(path: string): string | null }) {
  bindRule(id, readNetworkFile(workspace.readFile?.(NETWORK_FILE) ?? null))
}

export function bindRule(id: string, rule?: NetworkRule) {
  if (rule) inherited.set(id, intersectNetwork(inherited.get(id), rule)!)
}

export function agentNetwork(id: string): NetworkRule | undefined {
  if (invalid) return { mode: 'offline' }
  return intersectNetwork(owner.get(id), inherited.get(id))
}

export function templateNetwork(id: string) { return inherited.get(id) }

export function networkSuffix(id: string, rule: NetworkRule) {
  return createHash('sha256').update(JSON.stringify([id, rule])).digest('hex')
}

export function restrictedName(name: string): boolean {
  return /^adf-(fc-)?net-[0-9a-f]{64}$/.test(name)
}
