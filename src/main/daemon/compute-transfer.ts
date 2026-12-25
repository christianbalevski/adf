// The owner's fs_transfer for POST /agents/:id/compute/transfer, on an agent
// that runs here or whose file is only open. The file stays open until the
// copy ends, whatever happens to the client session that opened it. If the
// file is moved or deleted meanwhile, the answer says so.

import type { RuntimeAgentWorkspace, RuntimeService } from '../runtime/runtime-service'
import type { PodmanService } from '../services/podman.service'
import type { ToolResult } from '../../shared/types/tool.types'
import { buildComputeCapabilities, liveComputeCapabilities, type ComputeCapabilityInputs } from '../tools/built-in/compute-capabilities'
import { FsTransferTool, runOwnerFsTransfer, type ExternalCopier } from '../tools/built-in/fs-transfer.tool'
import type { ComputeTransfer, ComputeTransferInput } from './routes/compute-transfer-routes'

export interface ComputeTransferDeps {
  runtime: Pick<RuntimeService, 'withWorkspaceHeld' | 'getLoadedAgent' | 'networks'>
  podmanService: PodmanService | null
  settings: { get(key: string): unknown }
  /** Tests: the copies to and from external targets. */
  external?: ExternalCopier
}

export function createComputeTransfer({ runtime, podmanService, settings, external }: ComputeTransferDeps): ComputeTransfer {
  const copy = (agentId: string, input: ComputeTransferInput, { workspace, filePath }: RuntimeAgentWorkspace, opts: { signal: AbortSignal }): Promise<ToolResult> => {
    const registered = runtime.getLoadedAgent(agentId)?.agent.registry.get('fs_transfer')
    if (registered instanceof FsTransferTool) return runOwnerFsTransfer(registered, input, workspace, opts)
    // Not running, or running without the tool. Turning the tool off limits the
    // agent, not its owner, so build it as AgentRuntimeBuilder does.
    const inputs = (): ComputeCapabilityInputs => {
      const compute = settings.get('compute')
      return { network: runtime.networks.get(agentId), podmanService, computeSettings: compute, runtimeHostAllowed: (compute as { hostAccessEnabled?: unknown } | undefined)?.hostAccessEnabled === true }
    }
    const capabilities = liveComputeCapabilities(
      buildComputeCapabilities(workspace.getAgentConfig(), inputs()), () => workspace.getAgentConfig(), inputs, filePath ?? undefined)
    return runOwnerFsTransfer(new FsTransferTool(podmanService, capabilities, external), input, workspace, opts)
  }
  return (agentId, input, opts) => runtime.withWorkspaceHeld(agentId, async (agent, lost) => {
    try {
      const result = await copy(agentId, input, agent, opts)
      if (!result.isError || !lost()) return result
    } catch (err) {
      if (!lost()) throw err
    }
    return { content: 'The copy did not finish: ' + lost() + '.', isError: true }
  })
}
