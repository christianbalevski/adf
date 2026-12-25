export interface ModelRef { provider: string; model_id: string }

/** A loop of a running agent that does not run its saved model. */
export interface ModelNotInEffect {
  /** `main`, or a loop with its own model. */
  loop: string
  /** What is saved, why it is not in use, and where requests go now. */
  text: string
  /** `retry`: saving the same config again may apply it. `provider`: the saved provider does not exist, so another must be chosen. */
  fix?: 'retry' | 'provider'
  /** Where requests go now; absent when the loop does not run. */
  inUse?: ModelRef
}

type Config = { model?: ModelRef; loops?: Array<{ name: string; model?: ModelRef }> } | null | undefined

/** The state of the model that requests of `loop` use: its own, else main's. */
export function notInEffect(states: ModelNotInEffect[] | undefined, config: Config, loop: string): ModelNotInEffect | undefined {
  const own = config?.loops?.find(l => l.name === loop)?.model
  return states?.find(state => state.loop === (own ? loop : 'main'))
}

/** The model that requests of `loop` go to now: the saved one, unless it is not in effect. */
export function modelInUse(states: ModelNotInEffect[] | undefined, config: Config, loop: string): ModelRef | undefined {
  return notInEffect(states, config, loop)?.inUse ?? config?.loops?.find(l => l.name === loop)?.model ?? config?.model
}
