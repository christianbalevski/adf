interface ModelRef { provider: string; model_id: string }

/** A loop of a running agent whose saved model could not be applied: its requests still go to the model before it. */
export interface ModelNotInEffect {
  /** `main`, or a loop with its own model. */
  loop: string
  /** Why the saved model cannot be used. */
  reason: string
  /** Where requests go now. */
  inUse: ModelRef
  /** The saved model. An empty `model_id` is the provider's default model. Equal to `inUse`: only params or provider settings differ. */
  saved: ModelRef
}

/** The state as every client, error and tool result says it. */
export function modelNotInEffectText({ loop, reason, inUse, saved }: ModelNotInEffect): string {
  const [old, wanted] = [inUse, saved].map(m => (m.model_id ? `${m.provider}/${m.model_id}` : `the default model of ${m.provider}`))
  return `Requests${loop === 'main' ? '' : ` of loop "${loop}"`} still go to ${old}${wanted === old ? ' with the old params and provider settings' : `, not ${wanted}`}: ` +
    `${reason.replace(/\.$/, '')}. The next config save or a restart tries again.`
}
