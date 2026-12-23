import type { ComputePolicy } from '../../shared/types/compute.types'
import { POLICY_DEFAULTS, POOL_LIMITS, validatePolicy } from '../../shared/utils/compute-policy'

// One runtime per process. Freeze pool sizing and disk selection together
// before any agents start, so a settings edit cannot swap an active VM.
let saved = POLICY_DEFAULTS

export function loadComputePolicy(compute: unknown): void {
  const policy = { ...POLICY_DEFAULTS, ...(compute as { policy?: ComputePolicy })?.policy }
  const error = validatePolicy(policy)
  if (error) throw new Error('Invalid compute policy. ' + error)
  saved = policy
}

export function activePolicy(env = process.env): ComputePolicy {
  const ids = env.ADF_FIRECRACKER_AGENTS?.split(',').map(s => s.trim()).filter(Boolean)
  const limit = (key: keyof typeof POOL_LIMITS, raw?: string) => {
    const [min, max] = POOL_LIMITS[key]
    const value = Number(raw)
    return raw?.trim() && Number.isInteger(value) && value >= min && value <= max ? value : saved[key]
  }
  return {
    ...saved,
    ...(ids && { backend: 'podman', vmAgents: ids, containerAgents: [] }),
    vmImage: env.ADF_FIRECRACKER_IMAGE ?? saved.vmImage,
    vmMonitor: (env.ADF_FIRECRACKER_VMM ?? saved.vmMonitor) as ComputePolicy['vmMonitor'],
    vmNetwork: (env.ADF_FIRECRACKER_NETWORK ?? saved.vmNetwork) as ComputePolicy['vmNetwork'],
    maxStarts: limit('maxStarts', env.ADF_COMPUTE_MAX_STARTS),
    maxRunning: limit('maxRunning', env.ADF_COMPUTE_MAX_RUNNING),
    idleMinutes: limit('idleMinutes', env.ADF_COMPUTE_IDLE_MINUTES),
    warm: limit('warm', env.ADF_COMPUTE_WARM),
  }
}
