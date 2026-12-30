import { waitingText } from '../../../shared/local-models/waiting'
import { LOCAL_PROVIDER_ID } from '../../../shared/types/local-models.types'
import { apiFor, useOpenRuntime } from '../../utils/runtime-api'
import { isAgentWindow } from '../../utils/window-kind'
import { useLocalModels } from './local-models-state'

/** The text of a step. While a local model loads or reads the prompt for it, it says so. */
export function TurnPhase({ phase, model }: { phase: string; model: { provider: string; model_id?: string } | undefined }) {
  if ((phase !== 'Thinking…' && phase !== 'Compacting…') || model?.provider !== LOCAL_PROVIDER_ID) return <>{phase}</>
  return <LocalPhase phase={phase} modelId={model.model_id} />
}

function LocalPhase({ phase, modelId }: { phase: string; modelId: string | undefined }) {
  const runtimeId = useOpenRuntime()
  const { state } = useLocalModels(isAgentWindow ? window.adfApi : apiFor(runtimeId))
  const waiting = waitingText(state, modelId)
  if (!waiting) return <>{phase}</>
  return <>{phase === 'Compacting…' ? `Compacting · ${waiting}` : waiting}</>
}
