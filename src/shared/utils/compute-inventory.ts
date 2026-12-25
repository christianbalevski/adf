import type { ComputeAgent, ComputeInventory, ContainerSummary, ExecutionTarget } from '../types/compute.types'
import { activeTargetIds, assignedTargets, registeredEndpoint, resolveExecutionTargetAliases, targetEndpoint } from './compute-targets'

export interface Environment extends ContainerSummary {
  external?: ExecutionTarget
  assigned: ComputeAgent[]
  kind: string
  network: { label: string; description: string }
}

// A VM's creation labels can differ from the saved policy or a runtime override.
// Never infer that an existing environment is offline from a default.
export function guestNetwork(mode?: string) {
  if (mode === 'none') return { label: 'Offline', description: 'No external route. Local desktop and callback connections still work.' }
  if (mode === 'public') return { label: 'Public internet', description: 'Allows public IPv4 and DNS via the engine resolver. Blocks direct connections to private and link-local addresses.' }
  return { label: 'Unknown', description: 'Cannot verify the guest network policy.' }
}

export const externalNetwork = { label: 'Target managed', description: 'The target controls network access. ADF does not change or verify its firewall.' }
export const podmanNetwork = { label: 'Bridge', description: 'Outbound access follows the Podman bridge. ADF attempts to block new inbound connections from sibling containers.' }

function managedNetwork(c: ContainerSummary) {
  if (!c.managed || c.state === 'failed') return { label: 'Unknown', description: 'Network policy unavailable.' }
  if (c.restrictedNetwork === 'offline') return guestNetwork('none')
  if (c.restrictedNetwork === 'allowlist') return { label: 'Allowed sites', description: 'HTTPS and secure WebSockets on approved server names, port 443. Direct network access is off.' }
  if (c.name.startsWith('adf-fc-')) return guestNetwork(c.vmNetwork)
  if (c.outdated) return { label: 'Bridge · legacy', description: 'This container predates the peer firewall. Other containers may be able to connect.' }
  return podmanNetwork
}

export function environmentRows(inventory: ComputeInventory, targets: ExecutionTarget[]): Environment[] {
  const agents = inventory.agents ?? []
  const byName = new Map<string, ComputeAgent[]>()
  for (const agent of agents) {
    const names = new Set([agent.workspace, ...activeTargetIds(agent.targets).map(t => t === 'shared' ? 'adf-mcp' : t)])
    for (const name of names) {
      if (!byName.has(name)) byName.set(name, [])
      byName.get(name)!.push(agent)
    }
  }
  const rows: Environment[] = inventory.containers.map(c => ({
    ...c, network: managedNetwork(c), assigned: byName.get(c.name) ?? [],
    kind: c.name.startsWith('adf-fc-') ? ['VM', c.vmMonitor].filter(Boolean).join(' · ') : c.scope === 'shared' ? 'Shared Podman' : c.scope === 'legacy' ? 'Legacy' : 'Podman',
  }))
  // A working directory has the name its agents use. Two agents may use one name
  // for different directories, so only its ID tells such rows apart.
  const external = new Map(resolveExecutionTargetAliases(targets).map(({ alias, target }) => [target.id, { target, names: new Set([alias]) }]))
  for (const agent of agents) {
    if (agent.targets.every(id => registeredEndpoint(id) === id)) continue
    for (const { alias, target } of resolveExecutionTargetAliases(assignedTargets(targets, agent.targets))) {
      const row = external.get(target.id)
      if (row) row.names.add(alias)
      else external.set(target.id, { target, names: new Set([alias]) })
    }
  }
  for (const { target, names } of external.values()) {
    rows.push({
      id: target.id, name: [...names].join(', '), image: targetEndpoint(target) + ' · ' + target.workdir,
      managed: false, scope: 'legacy', state: 'unknown', running: false, status: 'Unchecked',
      kind: target.kind.replace('-', ' ') + ' · ' + target.engine,
      network: externalNetwork, external: target, assigned: byName.get(target.id) ?? [],
    })
  }
  return rows
}

export function matchesInventory(name: string, state: string, query: string, filter: string): boolean {
  return (!query || name.toLowerCase().includes(query.toLowerCase())) &&
    (filter === 'all' || state === filter || (filter === 'stopped' && ['exited', 'created', 'configured'].includes(state)))
}

export function environmentSearch(row: Environment): string {
  return [row.name, row.kind, row.vmNetwork, row.network.label, row.external?.name, row.image, row.agentName, row.agentId, ...row.assigned.map(a => a.name)].join(' ')
}
