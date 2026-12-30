/**
 * What the parts of the local models feature see of each other:
 * the engine service implements LocalModelsService; the daemon routes call it;
 * the provider factory sends requests through LocalModelsGateway.
 */
import type {
  LocalModelsArgs, LocalModelsErrorCode, LocalModelsOp, LocalModelsResult,
} from '../../shared/types/local-models.types'

export class LocalModelsError extends Error {
  constructor(readonly code: LocalModelsErrorCode, message: string) {
    super(message)
    this.name = 'LocalModelsError'
  }
}

/** The part of the service model requests use. */
export interface LocalModelsGateway {
  /** Starts the engine when it is not running. `origin` has no path, e.g. `http://127.0.0.1:51234`. Throws LocalModelsError with a sentence the owner can act on. */
  ensureReady(model: string, signal?: AbortSignal): Promise<{ origin: string; apiKey: string }>
  /** Tokens one request to `model` can use; undefined when not known. Synchronous: from the last known state. */
  contextLimit(model: string): number | undefined
  /** Ids of models that can run now (downloaded or in a folder). */
  installedModels(): Promise<string[]>
  /** Generation speed of a finished request, from the engine's `timings`. */
  recordSpeed(model: string, tokensPerSecond: number): void
  /** How far the engine is in reading the prompt of the present requests to `model`, 0–1; undefined when it reads none. */
  recordPrompt(model: string, progress: number | undefined): void
}

export interface LocalModelsService extends LocalModelsGateway {
  /** Runs one operation. Throws LocalModelsError. */
  call<Op extends LocalModelsOp>(op: Op, args: LocalModelsArgs<Op>): Promise<LocalModelsResult<Op>>
  /** Stops the engine and every download. Called on daemon shutdown. */
  close(): Promise<void>
}

let gateway: LocalModelsGateway | null = null

/** Set once by the daemon's composition root; tests set a fake. */
export function setLocalModelsGateway(next: LocalModelsGateway | null): void {
  gateway = next
}

export function getLocalModelsGateway(): LocalModelsGateway | null {
  return gateway
}
