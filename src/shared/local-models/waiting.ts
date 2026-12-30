import type { LocalModelsState } from '../types/local-models.types'

/** What a turn waits for before the model answers; null when it does not wait. */
export function waitingText(state: LocalModelsState | null, model: string | undefined): string | null {
  if (!state || !model) return null
  if (state.engine.status === 'installing') return 'Installing the engine…'
  if (state.engine.status === 'starting') return 'Starting the engine…'
  const found = state.models.find((m) => m.id === model)
  if (found?.promptProgress !== undefined) return `Reading the prompt… ${Math.round(found.promptProgress * 100)}%`
  if (found?.waitsForMemory) return 'Waiting for memory…'
  if (found?.status !== 'loading') return null
  return `Loading ${found.name}…${found.loadProgress ? ` ${Math.round(found.loadProgress * 100)}%` : ''}`
}
