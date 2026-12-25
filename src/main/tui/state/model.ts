// Which model a loop's requests go to: the saved one, unless the daemon says it is not in effect.

import * as shared from '../../../shared/utils/model-not-in-effect'
import type { ModelNotInEffect } from '../../../shared/utils/model-not-in-effect'
import { cjs } from '../interop'
import type { AgentEntry } from './types'

const FIX = { retry: ' Fix the provider with /provider, then /model retry.', provider: ' Choose a provider again with /model.' }

/** What the daemon says, and what to do about it here. */
export const notInEffectText = ({ text, fix }: ModelNotInEffect) => text + (fix ? FIX[fix] : '')

export const notInEffect = (agent: AgentEntry | undefined, loop: string) => cjs(shared).notInEffect(agent?.modelNotInEffect, agent?.config, loop)

export const modelInUse = (agent: AgentEntry | undefined, loop: string) => cjs(shared).modelInUse(agent?.modelNotInEffect, agent?.config, loop)
