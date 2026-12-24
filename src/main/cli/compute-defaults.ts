import type { ComputeConfig } from '../../shared/types/adf-v02.types'
import type { ComputeAgent } from '../../shared/types/compute.types'

export * from '../../shared/utils/compute-defaults'

/** An older daemon does not send `compute`: without a sure saved default, count it as unsaved. */
export function agentCompute(agent: ComputeAgent): ComputeConfig {
  return agent.compute ?? {
    enabled: agent.targets.includes('isolated'), host_access: agent.host, allowed_targets: agent.targets,
    ...(agent.defaultTarget !== agent.targets[0] && { default_target: agent.defaultTarget }),
  }
}
