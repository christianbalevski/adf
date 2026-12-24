// Which model a loop's requests go to: the saved one, unless the daemon says it is not in effect.

import { MAIN_LOOP } from '../api/types'
import * as notInEffectNs from '../../../shared/utils/model-not-in-effect'
import type { ModelNotInEffect } from '../../../shared/utils/model-not-in-effect'
import { cjs } from '../interop'
import type { AgentEntry } from './types'

const { modelNotInEffectText } = cjs(notInEffectNs)

/** The sentence, with what to do about it here. */
export const notInEffectText = (state: ModelNotInEffect) => `${modelNotInEffectText(state)} /model retry tries again now.`

/** A loop's own model override, if it has one. */
const ownModel = (agent: AgentEntry | undefined, loop: string) =>
  loop === MAIN_LOOP ? undefined : agent?.loops?.find(l => l.info.name === loop)?.info.config?.model

/** Why requests of (agent, loop) do not go to the saved model. A loop without its own model runs main's. */
export function notInEffect(agent: AgentEntry | undefined, loop: string): ModelNotInEffect | undefined {
  const name = ownModel(agent, loop) ? loop : MAIN_LOOP
  return agent?.modelNotInEffect?.find(state => state.loop === name)
}

/** The model requests of (agent, loop) go to now. */
export function modelInUse(agent: AgentEntry | undefined, loop: string): { provider?: string; model_id?: string } | undefined {
  return notInEffect(agent, loop)?.inUse ?? ownModel(agent, loop) ?? agent?.config?.model
}
