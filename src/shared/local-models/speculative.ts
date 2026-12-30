/** When a model drafts tokens. The daemon and the clients use the same rule. */
import type { LocalModelOptions } from '../types/local-models.types'

/** The speculative types of the owner's own `spec-type`. */
export function specTypes(advanced: LocalModelOptions['advanced']): string[] {
  return advanced?.find(({ key }) => key === 'spec-type')?.value.split(',') ?? []
}

export interface DraftHeads {
  /** A draft head in a file of its own. */
  file: boolean
  /** A draft head inside the model's file. */
  builtIn: boolean
}

/**
 * Without a setting, a head in its own file is used and a built-in one is not:
 * the engine can stop or hang with the built-in head of some models.
 */
export function automaticSpeculative(advanced: LocalModelOptions['advanced'], heads: DraftHeads): boolean {
  return heads.file || (heads.builtIn && specTypes(advanced).includes('draft-mtp'))
}

export function draftsTokens(options: LocalModelOptions, heads: DraftHeads): boolean {
  return (heads.file || heads.builtIn) && (options.speculative ?? automaticSpeculative(options.advanced, heads))
}
