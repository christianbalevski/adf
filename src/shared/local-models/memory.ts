import type { LocalModel, LocalModelsState } from '../types/local-models.types'

export interface ModelMemory {
  /** What models take now, one entry for each in memory. */
  models: { model: LocalModel; bytes: number }[]
  usedBytes: number
  /** The owner's limit, else what the device has for models. */
  mostBytes: number
  /** Models take more than the limit, or the machine is short of memory while they are loaded. */
  short: boolean
}

export function modelMemory({ models, hardware, memory }: LocalModelsState): ModelMemory {
  const inMemory = models.filter((m) => m.status === 'loaded' || m.status === 'loading')
    .map((model) => ({ model, bytes: model.memoryBytes ?? model.fit?.bytes ?? model.sizeBytes ?? 0 }))
  const usedBytes = inMemory.reduce((sum, { bytes }) => sum + bytes, 0)
  const { limitBytes, usableBytes } = hardware
  return {
    models: inMemory,
    usedBytes,
    mostBytes: limitBytes ?? usableBytes,
    short: inMemory.length > 0 && (memory?.high === true || (limitBytes !== undefined && usedBytes > limitBytes)),
  }
}
