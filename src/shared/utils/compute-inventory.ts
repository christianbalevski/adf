import type { ComputeAgent, ComputeInventory, ContainerSummary, ExecutionTarget } from '../types/compute.types'
import { assignedTargets, resolveExecutionTargetAliases, targetEndpoint } from './compute-targets'

export interface Environment extends ContainerSummary {
  external?: ExecutionTarget
  assigned: ComputeAgent[]
  kind: string
}

export function environmentRows(inventory: ComputeInventory, targets: ExecutionTarget[]): Environment[] {
  const agents = inventory.agents ?? []
  const byName = new Map<string, ComputeAgent[]>()
  for (const agent of agents) {
    const names = new Set([agent.workspace, ...agent.targets.map(t => t === 'shared' ? 'adf-mcp' : t)])
    for (const name of names) {
      if (!byName.has(name)) byName.set(name, [])
      byName.get(name)!.push(agent)
    }
  }
  const rows: Environment[] = inventory.containers.map(c => ({
    ...c, assigned: byName.get(c.name) ?? [],
    kind: c.name.startsWith('adf-fc-') ? ['VM', c.vmMonitor, c.vmNetwork].filter(Boolean).join(' · ') : c.scope === 'shared' ? 'Shared Podman' : c.scope === 'legacy' ? 'Legacy' : 'Podman',
  }))
  for (const { alias, target } of resolveExecutionTargetAliases(assignedTargets(targets, agents.flatMap(a => a.targets)))) {
    rows.push({
      id: target.id, name: alias, image: targetEndpoint(target) + ' · ' + target.workdir,
      managed: false, scope: 'legacy', state: 'unknown', running: false, status: 'Unchecked',
      kind: target.kind.replace('-', ' ') + ' · ' + target.engine,
      external: target, assigned: byName.get(target.id) ?? [],
    })
  }
  return rows
}

export function matchesInventory(name: string, state: string, query: string, filter: string): boolean {
  return (!query || name.toLowerCase().includes(query.toLowerCase())) &&
    (filter === 'all' || state === filter || (filter === 'stopped' && ['exited', 'created', 'configured'].includes(state)))
}

export function environmentSearch(row: Environment): string {
  return [row.name, row.kind, row.external?.name, row.image, row.agentName, row.agentId, ...row.assigned.map(a => a.name)].join(' ')
}
