/** An in-memory daemon for the terminal surfaces of local models. */
import {
  DEFAULT_LOCAL_MODELS_SETTINGS, type CatalogDetail, type LocalModel, type LocalModelsArgs, type LocalModelsCall, type LocalModelsOp,
  type LocalModelsState,
} from '../../../src/shared/types/local-models.types'

export const GB = 1e9
export const QWEN = 'org-1/Qwen3-8B-GGUF:Q4_K_M'
export const GEMMA = 'org-2/gemma-4-12b-GGUF:Q8_0'

export const localModel = (over: Partial<LocalModel> = {}): LocalModel => ({
  id: QWEN, name: 'Qwen3 8B', source: 'download', repo: 'org-1/Qwen3-8B-GGUF', quant: 'Q4_K_M', status: 'unloaded',
  sizeBytes: 5 * GB, vision: false, context: 32768, options: {}, ...over,
})

export const localState = (over: Partial<LocalModelsState> = {}): LocalModelsState => ({
  settings: { ...DEFAULT_LOCAL_MODELS_SETTINGS },
  engine: { status: 'running', version: 'b13663', pinnedVersion: 'b13663', url: 'http://127.0.0.1:11535/v1' },
  hardware: { platform: 'darwin', arch: 'arm64', cpu: 'Apple M3 Pro', cores: 12, ramBytes: 36 * 2 ** 30, unifiedMemory: true, gpus: [], backend: 'metal', usableBytes: 27 * 2 ** 30, maxBytes: 27 * 2 ** 30 },
  models: [localModel(), localModel({ id: GEMMA, name: 'gemma 4 12b', repo: 'org-2/gemma-4-12b-GGUF', quant: 'Q8_0', status: 'loaded', sizeBytes: 12.7 * GB, tokensPerSecond: 31.4 })],
  modelsDir: '/Users/me/models',
  foundFolders: [],
  hasHfToken: false,
  ...over,
})

export const NEW_REPO = 'org-3/Phi-5-GGUF'
export const catalogDetail: CatalogDetail = {
  repo: NEW_REPO, name: 'Phi 5', owner: 'org-3', tested: true, description: 'Small and quick.', facts: { tools: true, contextLength: 131072, parameterCount: 4e9 },
  vision: true, gated: false, url: `https://huggingface.co/${NEW_REPO}`, sidecars: ['mmproj'], sizeBytes: 3 * GB,
  fit: { verdict: 'fits', bytes: 4 * 2 ** 30, context: 32768 },
  files: [
    { model: `${NEW_REPO}:Q4_K_M`, quant: 'Q4_K_M', sizeBytes: 3 * GB, files: 1, fit: { verdict: 'fits', bytes: 4 * 2 ** 30, context: 32768 }, recommended: true, installed: false },
    { model: `${NEW_REPO}:F16`, quant: 'F16', sizeBytes: 60 * GB, files: 2, fit: { verdict: 'too-large', bytes: 64 * 2 ** 30, context: 32768 }, recommended: false, installed: false },
  ],
}

type Handler = (args: never, fake: FakeLocalModels) => unknown

export interface FakeLocalModels {
  state: LocalModelsState
  calls: Array<[LocalModelsOp, unknown]>
  call: LocalModelsCall
}

/** Answers `state` and the catalog; every other operation answers the state too, unless `handlers` has it. */
export function fakeLocalModels(over: Partial<LocalModelsState> = {}, handlers: Partial<Record<LocalModelsOp, Handler>> = {}): FakeLocalModels {
  const fake = { state: localState(over), calls: [] } as unknown as FakeLocalModels
  fake.call = (async (op: LocalModelsOp, args?: LocalModelsArgs<LocalModelsOp>) => {
    fake.calls.push([op, args])
    const handler = handlers[op]
    if (handler) return structuredClone(await handler(args as never, fake) ?? fake.state)
    if (op === 'catalog.tested') return { entries: [catalogDetail] }
    if (op === 'catalog.search') return { entries: [catalogDetail], cursor: 'next' }
    if (op === 'catalog.detail') return structuredClone(catalogDetail)
    return structuredClone(fake.state)
  }) as LocalModelsCall
  return fake
}
