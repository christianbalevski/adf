import { LOCAL_PROVIDER_ID } from '../../../shared/types/local-models.types'
import { effectiveCompactThreshold } from '../../../shared/utils/compact-threshold'
import { resolveCompactThreshold } from '../../../shared/utils/context-breakdown'
import { modelInUse } from '../../../shared/utils/model-not-in-effect'
import { useAgentStore } from '../../stores/agent.store'
import { apiFor, useOpenRuntime } from '../../utils/runtime-api'
import { isAgentWindow } from '../../utils/window-kind'
import { useLocalModels } from './local-models-state'

/**
 * The point a loop of the open agent compacts at. A local model's context can
 * be smaller than the threshold set for the loop; the daemon then compacts
 * earlier, by the same function. `fixed`: tokens of the instructions and
 * tools, when they are measured.
 */
export function useCompactThreshold(loop: string, fixed?: number): { value: number; loweredFrom?: number } {
  const value = useAgentStore((s) => resolveCompactThreshold(s.config, loop).value)
  const isSet = useAgentStore((s) => resolveCompactThreshold(s.config, loop).source !== 'default')
  const modelId = useAgentStore((s) => {
    const model = modelInUse(s.modelNotInEffect, s.config, loop)
    return model?.provider === LOCAL_PROVIDER_ID ? model.model_id : undefined
  })
  const runtimeId = useOpenRuntime()
  const { state } = useLocalModels(isAgentWindow ? window.adfApi : apiFor(runtimeId), modelId !== undefined)
  if (modelId === undefined) return { value }
  return effectiveCompactThreshold(isSet ? value : undefined, state?.models.find((m) => m.id === modelId)?.context, fixed)
}
