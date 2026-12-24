import type { ComputeConfig } from '../types/adf-v02.types'
import type { ComputePolicy } from '../types/compute.types'

export const POLICY_DEFAULTS: ComputePolicy = {
  workspace: 'shared', backend: 'podman', vmMonitor: 'firecracker', vmNetwork: 'none',
  vmImage: '', vmAgents: [], containerAgents: [], maxStarts: 2, maxRunning: 0, idleMinutes: 15, warm: 0,
}

export const POOL_LIMITS = {
  maxStarts: [1, 64], maxRunning: [0, 100000], idleMinutes: [0, 1440], warm: [0, 8],
} as const

export function validatePolicy(policy: ComputePolicy): string | undefined {
  if (!['shared', 'private'].includes(policy.workspace) || !['podman', 'vm'].includes(policy.backend)
    || !['firecracker', 'jailer', 'qemu'].includes(policy.vmMonitor)
    || !['none', 'public'].includes(policy.vmNetwork)) return 'Invalid workspace, backend, monitor or network.'
  for (const [key, [min, max]] of Object.entries(POOL_LIMITS)) {
    const n = policy[key as keyof typeof POOL_LIMITS]
    if (!Number.isInteger(n) || n < min || n > max) return key + ' must be a whole number from ' + min + ' to ' + max + '.'
  }
  for (const ids of [policy.vmAgents, policy.containerAgents]) {
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id.trim())) return 'Use a list of agent IDs.'
  }
  if (policy.vmAgents.some(id => policy.containerAgents.includes(id))) return 'Choose only one backend per agent.'
  if (typeof policy.vmImage !== 'string') return 'Enter the full 64-character local VM supervisor image ID.'
  if ((policy.vmImage || policy.backend === 'vm' || policy.vmAgents.length) && !/^(sha256:)?[a-f0-9]{64}$/.test(policy.vmImage)) {
    return 'Enter the full 64-character local VM supervisor image ID.'
  }
}

/** A usable policy from a saved one: valid fields stay, each invalid one takes
 * a safe value and is listed. An unreadable workspace becomes private. A VM
 * without a valid image stays a VM, so its start fails instead of moving to Podman. */
export function repairPolicy(saved: unknown): { policy: ComputePolicy; problems: string[] } {
  const policy: ComputePolicy = { ...POLICY_DEFAULTS }
  if (saved === undefined || saved === null) return { policy, problems: [] }
  if (typeof saved !== 'object' || Array.isArray(saved)) return { policy: { ...policy, workspace: 'private' }, problems: ['policy is not an object'] }
  const problems: string[] = []
  const probe: ComputePolicy = { ...POLICY_DEFAULTS, vmImage: '0'.repeat(64) }
  for (const [key, value] of Object.entries(saved)) {
    if (!Object.hasOwn(POLICY_DEFAULTS, key) || value === undefined) continue
    const error = validatePolicy({ ...probe, [key]: value })
    if (!error) { Object.assign(policy, { [key]: value }); continue }
    problems.push(key + ': ' + error)
    if (key === 'workspace') policy.workspace = 'private'
    if ((key === 'vmAgents' || key === 'containerAgents') && Array.isArray(value)) {
      policy[key] = value.filter(id => typeof id === 'string' && id.trim())
    }
  }
  if (policy.vmAgents.some(id => policy.containerAgents.includes(id))) {
    problems.push('containerAgents: Choose only one backend per agent.')
    policy.containerAgents = policy.containerAgents.filter(id => !policy.vmAgents.includes(id))
  }
  return { policy, problems }
}

export function inheritsWorkspace(c?: ComputeConfig): boolean {
  return !c?.enabled && !c?.allowed_targets && !c?.target && !c?.default_target
}

export function privateWorkspace(c: ComputeConfig | undefined, policy: Pick<ComputePolicy, 'workspace'>): boolean {
  return c?.enabled === true || (inheritsWorkspace(c) && policy.workspace === 'private')
}

export function usesVm(id: string, policy: ComputePolicy): boolean {
  return policy.vmAgents.includes(id) || (policy.backend === 'vm' && !policy.containerAgents.includes(id))
}

export function commandTargets(c: ComputeConfig | undefined, policy: ComputePolicy): string[] {
  return c?.allowed_targets ?? (c?.target ? [c.target] : [
    ...(privateWorkspace(c, policy) ? ['isolated'] : []), 'shared', ...(c?.host_access ? ['host'] : []),
  ])
}

export function withWorkspace(c: ComputeConfig | undefined, choice: 'inherit' | 'shared' | 'private'): ComputeConfig {
  const { target, allowed_targets, default_target, ...rest } = c ?? { enabled: false }
  // host_access without a host command target is a grant for MCP servers only. Keep it that way.
  const host = routesHost(c)
  const external = (allowed_targets ?? (target ? [target] : [])).filter(t => !['shared', 'isolated', 'host'].includes(t))
  if (choice === 'inherit') {
    if (external.length) throw new Error('Remove additional targets before following the runtime default.')
    return { ...rest, enabled: false }
  }
  const primary = choice === 'private' ? 'isolated' : 'shared'
  const targets = [primary, ...external, ...(host ? ['host'] : [])]
  if (targets.length > 20) throw new Error('Remove an additional target before changing workspaces.')
  return { ...rest, enabled: choice === 'private', allowed_targets: targets, default_target: primary }
}

/** Whether agent commands can run on the host. host_access alone also covers MCP servers. */
export function routesHost(c?: ComputeConfig): boolean {
  return !!c?.host_access && (c.allowed_targets ?? (c.target ? [c.target] : ['host'])).includes('host')
}
