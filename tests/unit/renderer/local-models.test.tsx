import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AdfApi } from '../../../src/preload/api'
import { LOCAL_PROVIDER_ID, DEFAULT_LOCAL_MODELS_SETTINGS, type CatalogEntry, type LocalModel, type LocalModelsState } from '../../../src/shared/types/local-models.types'
import type { ProviderConfig } from '../../../src/shared/types/ipc.types'
import { estimateFit } from '../../../src/shared/local-models/fit'
import {
  cleanOptions, contextSteps, formatContext, localDefaultModel, localModelLabel, localProviderDetail, optionsFit, progressText, searchText,
} from '../../../src/renderer/components/local-models/local-models-view'
import { waitingText } from '../../../src/shared/local-models/waiting'
import { MemoryPill, memoryTip } from '../../../src/renderer/components/local-models/MemoryPill'
import { readLocalModels, runLocalModels, saveLocalModelsSettings, useLocalModels } from '../../../src/renderer/components/local-models/local-models-state'
import { LocalModelsPage } from '../../../src/renderer/components/local-models/LocalModelsPage'
import { LocalProviderForm } from '../../../src/renderer/components/local-models/LocalProviderForm'
import { useCompactThreshold } from '../../../src/renderer/components/local-models/useCompactThreshold'
import { useAgentStore } from '../../../src/renderer/stores/agent.store'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'
import { REVEAL_IN_FOLDER_LABEL } from '../../../src/renderer/utils/platform'
import { TurnPhase } from '../../../src/renderer/components/local-models/TurnPhase'
import { ProvidersPanel } from '../../../src/renderer/components/providers/ProvidersPanel'
import { addedProviders, settledDefaultId } from '../../../src/renderer/components/providers/local-provider'
import type { ContextMenuItem } from '../../../src/renderer/components/common/ContextMenu'
import { mount, settle, type HostNode, type Mounted } from './support/host-render'
import { stubPanelWindow } from './support/panel-window'

;(globalThis as { React?: typeof React }).React = React

// The shared menu's portal needs a browser DOM and has its own test.
vi.mock('../../../src/renderer/components/common/ContextMenu', () => ({
  ContextMenu: ({ position, items = [] }: { position: unknown; items?: ContextMenuItem[] }) => position
    ? <div role="menu">{items.map((item) => <button key={item.label} role="menuitem" disabled={item.disabled} onClick={item.onSelect}>{item.label}</button>)}</div>
    : null,
}))

const GB = 1e9
const GIB = 2 ** 30
const QWEN = 'ggml-org/Qwen4-35B-A3B-GGUF:Q8_0'

const facts = { architecture: 'qwen4moe', contextLength: 262144, blockCount: 48, embeddingLength: 2048, headCount: 16, headCountKv: 2, keyLength: 128, valueLength: 128, tools: true }

function machine(patch: Partial<LocalModelsState> = {}): LocalModelsState {
  return {
    settings: { ...DEFAULT_LOCAL_MODELS_SETTINGS },
    engine: { status: 'running', version: 'b1', pinnedVersion: 'b1', url: 'http://127.0.0.1:11535/v1' },
    hardware: { platform: 'darwin', arch: 'arm64', cpu: 'Apple M4 Max', cores: 16, ramBytes: 64 * GIB, unifiedMemory: true, gpus: [], backend: 'metal', usableBytes: 48 * GIB, maxBytes: 48 * GIB },
    models: [], modelsDir: '/Users/me/models', foundFolders: [], hasHfToken: false,
    ...patch,
  }
}

const model = (patch: Partial<LocalModel> = {}): LocalModel => ({
  id: QWEN, name: 'Qwen4-35B-A3B', source: 'download', repo: 'ggml-org/Qwen4-35B-A3B-GGUF', quant: 'Q8_0',
  status: 'unloaded', sizeBytes: 20 * GB, facts, vision: false, options: {}, context: 65536, ...patch,
})

const entry = (patch: Partial<CatalogEntry> = {}): CatalogEntry => ({
  repo: 'ggml-org/Qwen4-35B-A3B-GGUF', name: 'Qwen4-35B-A3B', owner: 'ggml-org', tested: true, recommendedModel: QWEN,
  facts, vision: false, gated: false, sizeBytes: 20 * GB, fit: { verdict: 'fits', bytes: 22 * GB, context: 65536 }, ...patch,
})

/** An adfApi whose local models answer from `state`; `calls` has every op but `state`. */
function fakeApi(state: LocalModelsState, answers: Record<string, unknown> = {}) {
  const calls: [string, unknown][] = []
  const box = { state }
  const localModels = vi.fn(async (op: string, args?: unknown) => {
    if (op === 'state') return structuredClone(box.state)
    calls.push([op, args])
    const answer = answers[op]
    if (answer instanceof Error) throw answer
    if (typeof answer === 'function') return (answer as (a: unknown) => unknown)(args)
    return answer ?? (op === 'catalog.tested' ? { entries: [entry()] } : structuredClone(box.state))
  })
  return { api: { localModels, platform: 'darwin' } as unknown as AdfApi, calls, box, localModels }
}

let ui: Mounted | undefined
/** One page at a time: a page that stays mounted goes on polling after its test. */
function show(element: React.ReactNode): void {
  ui?.unmount()
  ui = mount(element)
}
beforeEach(() => { stubPanelWindow({}) })
afterEach(() => {
  ui?.unmount()
  if (ui) expect(ui.errors).toEqual([])
  ui = undefined
  vi.unstubAllGlobals()
})

const button = (label: string): HostNode => {
  const words = (n: HostNode): string => (n.text ?? '') + n.children.map(words).join('')
  const found = ui!.find((n) => n.type === 'button' && (n.props['aria-label'] === label || words(n).trim() === label))
  expect(found.length, `button ${label}`).toBeGreaterThan(0)
  return found[0]
}
const select = (label: string): HostNode => ui!.find((n) => n.type === 'select' && n.props['aria-label'] === label)[0]
const press = async (label: string) => { (button(label).props.onClick as (e: unknown) => void)({ currentTarget: { getBoundingClientRect: () => ({ right: 0, bottom: 0 }) } }); await settle() }

async function openPage(api: AdfApi, props: Partial<React.ComponentProps<typeof LocalModelsPage>> = {}): Promise<void> {
  stubPanelWindow({ localModels: api.localModels, revealInFolder: (api as Partial<AdfApi>).revealInFolder })
  show(<LocalModelsPage serverName={null} providers={[]} setProviders={() => {}} defaultProviderId={undefined} setDefaultProviderId={() => {}} {...props} />)
  await settle()
}

describe('texts and numbers', () => {
  it('context steps end at the trained length and keep a set value', () => {
    const steps = contextSteps(40960, 12000)
    expect(steps.at(-1)).toBe(40960)
    expect(steps).toContain(12000)
    expect([...steps].sort((a, b) => a - b)).toEqual(steps)
    expect(formatContext(65536)).toBe('64K')
  })

  it('the memory estimate follows the options and keeps the server\'s projector and draft head', () => {
    const base = { facts, sizeBytes: 20 * GB, kvCache: 'f16' as const, parallel: 1, hardware: machine().hardware }
    const m = model({ vision: true, fit: estimateFit({ ...base, sidecarBytes: 2 * GB, context: 65536 }) })
    const at = (options: LocalModel['options']) => optionsFit(m, options, machine())!.bytes
    expect(Math.abs(at({ context: 65536 }) - m.fit!.bytes)).toBeLessThan(10)
    expect(at({ context: 131072 })).toBeGreaterThan(at({ context: 65536 }))
    expect(at({ context: 65536, kvCache: 'q8_0' })).toBeLessThan(at({ context: 65536 }))
    expect(at({ context: 65536, vision: false })).toBeLessThan(at({ context: 65536 }) - 2 * GB)
    expect(optionsFit(model({ facts: undefined }), {}, machine())).toBeNull()
  })

  it('options without a value are automatic', () => {
    expect(cleanOptions({ context: undefined, kvCache: 'q8_0', advanced: [] })).toEqual({ kvCache: 'q8_0' })
  })

  it('a Hugging Face address searches its repository; ids shorten to names', () => {
    expect(searchText('https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/tree/main')).toBe('unsloth/Qwen3.5-9B-GGUF')
    expect(searchText('  qwen coder ')).toBe('qwen coder')
    expect(localModelLabel(QWEN)).toBe('Qwen4-35B-A3B')
    expect(localModelLabel('publisher/repo/llama-3-8b-Q4_K_M.gguf')).toBe('llama-3-8b-Q4_K_M')
    expect(progressText({ doneBytes: 1 * GB, totalBytes: 4 * GB, bytesPerSecond: 50e6 })).toMatch(/1\.0 GB of 4\.0 GB/)
  })

  it('what a turn waits for', () => {
    expect(waitingText(machine({ models: [model({ status: 'loading', loadProgress: 0.42 })] }), QWEN)).toBe('Loading Qwen4-35B-A3B… 42%')
    expect(waitingText(machine({ engine: { status: 'starting', pinnedVersion: 'b1' } }), QWEN)).toBe('Starting the engine…')
    expect(waitingText(machine({ models: [model({ status: 'loaded', promptProgress: 0 })] }), QWEN)).toBe('Reading the prompt… 0%')
    expect(waitingText(machine({ models: [model({ status: 'loaded', promptProgress: 0.494 })] }), QWEN)).toBe('Reading the prompt… 49%')
    expect(waitingText(machine({ models: [model({ status: 'loaded' })] }), QWEN)).toBeNull()
    expect(waitingText(null, QWEN)).toBeNull()
  })
})

describe('the built-in provider in the list', () => {
  const providers = [{ id: LOCAL_PROVIDER_ID }, { id: 'p1' }]

  it('does not count as set up, and is the default only when chosen', () => {
    expect(addedProviders([{ id: LOCAL_PROVIDER_ID }])).toEqual([])
    expect(settledDefaultId(providers, undefined)).toBe('p1')
    expect(settledDefaultId(providers, 'gone')).toBe('p1')
    expect(settledDefaultId(providers, LOCAL_PROVIDER_ID)).toBe(LOCAL_PROVIDER_ID)
    expect(settledDefaultId([{ id: LOCAL_PROVIDER_ID }], undefined)).toBeUndefined()
  })

  it('its line names the models and the default', () => {
    expect(localProviderDetail(machine(), '')).toBe('No models yet')
    expect(localProviderDetail(machine({ models: [model()] }), 'gone')).toBe('1 model · Qwen4-35B-A3B')
    expect(localDefaultModel(undefined, machine({ models: [model({ status: 'downloading' })] }))).toBeUndefined()
  })

  it('Settings → Providers keeps the empty state, and the row has no address', async () => {
    const { api } = fakeApi(machine())
    stubPanelWindow({ localModels: api.localModels })
    const local = { id: LOCAL_PROVIDER_ID, type: 'openai-compatible', preset: 'local-models', name: 'Local models', baseUrl: 'http://127.0.0.1:11535/v1', defaultModel: '' } as ProviderConfig
    show(<ProvidersPanel loaded providers={[local]} setProviders={() => {}} defaultProviderId={undefined} setDefaultProviderId={() => {}} flushSave={() => {}} saveFailure={null} onOpenTemplate={() => {}} />)
    await settle()
    expect(ui.text()).toContain('No providers yet')
    expect(ui.text()).toContain('Local models')
    expect(ui.text()).toContain('No models yet')
    expect(ui.text()).not.toContain('127.0.0.1')
  })
})

describe('the state store', () => {
  it('a refusal is kept for its target and the busy mark goes', async () => {
    const { api } = fakeApi(machine({ models: [model()] }), { 'model.load': new Error('There is not enough memory.') })
    let seen: ReturnType<typeof useLocalModels> | undefined
    const Probe = () => { seen = useLocalModels(api); return null }
    show(<Probe />)
    await settle()
    const outcome = await runLocalModels(api, QWEN, 'model.load', { model: QWEN })
    await settle()
    expect(outcome).toEqual({ ok: false, error: 'There is not enough memory.' })
    expect(seen!.failures[QWEN]).toBe('There is not enough memory.')
    expect(seen!.busy[QWEN]).toBeUndefined()
  })

  it('a setting shows at once and goes back when the server refuses it', async () => {
    let refuse: (err: Error) => void = () => {}
    const { api } = fakeApi(machine(), { 'settings.update': () => new Promise((_resolve, reject) => { refuse = reject }) })
    let seen: ReturnType<typeof useLocalModels> | undefined
    const Probe = () => { seen = useLocalModels(api); return null }
    show(<Probe />)
    await settle()
    const saving = saveLocalModelsSettings(api, { parallel: 4 })
    await settle()
    expect(seen!.state!.settings.parallel).toBe(4)
    refuse(new Error('No.'))
    expect(await saving).toMatchObject({ ok: false, error: 'No.' })
    await settle()
    expect(seen!.state!.settings.parallel).toBe(1)
  })

  it('a read that started before an operation ended does not undo its answer', async () => {
    const { api, localModels } = fakeApi(machine(), { 'model.download': () => machine({ models: [model({ status: 'downloading' })] }) })
    let seen: ReturnType<typeof useLocalModels> | undefined
    const Probe = () => { seen = useLocalModels(api); return null }
    show(<Probe />)
    await settle()
    let late: (state: LocalModelsState) => void = () => {}
    localModels.mockImplementationOnce(() => new Promise((resolve) => { late = resolve as typeof late }))
    const reading = readLocalModels(api)
    await runLocalModels(api, QWEN, 'model.download', { model: QWEN })
    late(machine())
    await reading
    await settle()
    expect(seen!.state!.models).toHaveLength(1)
  })
})

describe('Settings → Local models', () => {
  it('without models it opens on the recommended ones; one button downloads', async () => {
    const { api, calls } = fakeApi(machine({ engine: { status: 'not-installed', pinnedVersion: 'b1', downloadBytes: 10e6 }, foundFolders: [{ path: '/Users/me/.lmstudio/models', app: 'LM Studio', models: 12 }] }))
    await openPage(api)
    expect(ui!.text()).toContain('Recommended')
    expect(ui!.text()).not.toMatch(/tested/i)
    expect(ui!.text()).toContain('LM Studio, 12 models')
    const download = ui!.find((n) => n.type === 'button' && String(n.props['aria-label'] ?? '').startsWith('Download Qwen4'))[0]
    ;(download.props.onClick as () => void)()
    await settle()
    expect(calls).toContainEqual(['model.download', { model: QWEN }])
    expect(calls.some(([op]) => op === 'engine.install')).toBe(false)
  })

  it('adds the folder of LM Studio next to the ones there', async () => {
    const state = machine({ foundFolders: [{ path: '/Users/me/.lmstudio/models', app: 'LM Studio', models: 12 }] })
    state.settings.folders = ['/Users/me/other']
    const { api, calls } = fakeApi(state)
    await openPage(api)
    await press('Add LM Studio')
    expect(calls).toContainEqual(['settings.update', { folders: ['/Users/me/other', '/Users/me/.lmstudio/models'] }])
  })

  it('a model row: its actions, and what agents cannot do with it', async () => {
    const { api, calls } = fakeApi(machine({ models: [model({ facts: { ...facts, tools: false } }), model({ id: 'a/b-GGUF:Q4', name: 'b', status: 'downloading', facts: undefined, progress: { doneBytes: 1, totalBytes: 2 } })] }))
    await openPage(api)
    expect(ui!.text()).toContain('Agents cannot use tools with this model.')
    await press('Load Qwen4-35B-A3B')
    await press('Pause b')
    expect(calls).toEqual([['model.load', { model: QWEN }], ['model.pause', { model: 'a/b-GGUF:Q4' }]])
    expect(ui!.find((n) => n.props['aria-label'] === 'Options for b')).toHaveLength(0)
  })

  it('options: a change saves the whole set, Speculative decoding needs a draft head, Reset is automatic', async () => {
    const { api, calls } = fakeApi(machine({ models: [model({ options: { kvCache: 'q8_0' } })] }))
    await openPage(api)
    await press('Options for Qwen4-35B-A3B')
    expect(select('Speculative decoding').props.disabled).toBe(true)
    const context = select('Context')
    ;(context.props.onChange as (e: unknown) => void)({ target: { value: '32768' } })
    await settle()
    expect(calls.at(-1)).toEqual(['model.options', { model: QWEN, options: { kvCache: 'q8_0', context: 32768 } }])
    expect(ui!.text()).not.toContain('about 12,000 tokens')
    await press('Reset')
    expect(calls.at(-1)).toEqual(['model.options', { model: QWEN, options: {} }])
  })

  it('a draft head inside the model is off until it is turned on', async () => {
    const { api, calls } = fakeApi(machine({ models: [model({ facts: { ...facts, draftHead: true } })] }))
    await openPage(api)
    await press('Options for Qwen4-35B-A3B')
    expect(ui!.text()).toContain('Automatic ( off )')
    ;(select('Speculative decoding').props.onChange as (e: unknown) => void)({ target: { value: 'on' } })
    await settle()
    expect(calls.at(-1)).toEqual(['model.options', { model: QWEN, options: { speculative: true } }])
  })

  it('Advanced: the common options are fields, empty is the default, and other rows stay', async () => {
    const { api, calls } = fakeApi(machine({ models: [model({ options: { advanced: [{ key: 'seed', value: '7' }, { key: 'top-k', value: '20' }] } })] }))
    await openPage(api)
    await press('Options for Qwen4-35B-A3B')
    const field = (label: string) => ui!.find((n) => n.type === 'input' && n.props['aria-label'] === label)[0]
    const type = async (label: string, value: string) => {
      ;(field(label).props.onChange as (e: unknown) => void)({ target: { value } }); await settle()
      ;(field(label).props.onBlur as (e: unknown) => void)({}); await settle()
    }
    expect([field('temp').props.value, field('top-k').props.value, field('Option 1').props.value]).toEqual(['', '20', 'seed'])
    expect(ui!.find((n) => n.type === 'a' && n.props.href === 'https://github.com/ggml-org/llama.cpp/blob/b1/tools/server/README.md')).toHaveLength(1)
    // Leaving a field as it was saves nothing.
    await type('top-k', '20')
    expect(calls.filter(([op]) => op === 'model.options')).toHaveLength(0)
    await type('temp', '0.6')
    expect(calls.at(-1)).toEqual(['model.options', { model: QWEN, options: { advanced: [{ key: 'temp', value: '0.6' }, { key: 'top-k', value: '20' }, { key: 'seed', value: '7' }] } }])
  })

  it('the menu shows a model in its folder; only a download can be deleted', async () => {
    const revealInFolder = vi.fn(async () => {})
    const { api } = fakeApi(machine({ models: [model({ source: 'folder', path: '/Users/me/models/a.gguf' })] }))
    await openPage({ ...api, revealInFolder } as unknown as AdfApi)
    await press('More for Qwen4-35B-A3B')
    const items = ui!.find((n) => n.props.role === 'menuitem')
    expect(items.map((item) => item.children[0].text).slice(-2)).toEqual([REVEAL_IN_FOLDER_LABEL, 'Delete'])
    expect(items.at(-1)!.props.disabled).toBe(true)
    ;(items.at(-2)!.props.onClick as () => void)()
    await settle()
    expect(revealInFolder).toHaveBeenCalledWith('/Users/me/models/a.gguf')
  })

  it('settings that wait for a request to end are a notice, not a failure', async () => {
    await openPage(fakeApi(machine({ engine: { status: 'running', version: 'b1', pinnedVersion: 'b1', pending: true }, models: [model()] })).api)
    const line = ui!.find((n) => n.props.role === 'status' && n.children.some((c) => c.text === 'The new settings apply when the current request ends.'))
    expect(line).toHaveLength(1)
    expect(ui!.find((n) => n.props.role === 'alert')).toHaveLength(0)
  })

  it('a small context says what agents use of it', async () => {
    await openPage(fakeApi(machine({ models: [model({ options: { context: 16384 } })] })).api)
    await press('Options for Qwen4-35B-A3B')
    expect(ui!.text()).toContain('Agents use about 12,000 tokens for instructions and tools')
  })

  it('the files of a repository show size and memory; a table on disk is explained', async () => {
    const detail = { ...entry(), sidecars: [], url: 'https://huggingface.co/ggml-org/Qwen4-35B-A3B-GGUF', files: [{ model: QWEN, quant: 'Q8_0', sizeBytes: 40 * GB, files: 1, fit: { verdict: 'fits', bytes: 24 * GIB, context: 65536 }, recommended: true, installed: false }] }
    const { api } = fakeApi(machine(), { 'catalog.detail': detail })
    await openPage(api)
    ;(ui!.find((n) => n.type === 'button' && n.props['aria-expanded'] === false)[0].props.onClick as () => void)()
    await settle()
    expect(ui!.text()).toMatch(/Size 40\.0 GB Memory 24(\.0)? GB/)
    expect(ui!.text()).toContain('Part of this model stays on disk')
  })

  it('a failed engine says why and starts again; another server is named; an unsupported machine offers nothing', async () => {
    const failed = fakeApi(machine({ engine: { status: 'failed', version: 'b1', pinnedVersion: 'b1', error: 'The engine stopped. Its log has the reason.' }, models: [model()] }))
    await openPage(failed.api, { serverName: 'box-1' })
    expect(ui!.text()).toContain('The engine stopped. Its log has the reason.')
    expect(ui!.text()).toMatch(/Models run on box-1/)
    await press('Start')
    expect(failed.calls).toContainEqual(['engine.start', undefined])
    ui!.unmount()
    await openPage(fakeApi(machine({ engine: { status: 'unsupported', pinnedVersion: 'b1', error: 'Local models do not run on this machine.' } })).api)
    expect(ui!.text()).toContain('Local models do not run on this machine.')
    expect(ui!.text()).not.toContain('Browse')
  })

  it('the key: shown when asked, and the refusal when the browser is on another machine', async () => {
    const { api } = fakeApi(machine({ models: [model()] }), { 'engine.key': new Error('The key is available on the server\'s own computer only.') })
    await openPage(api)
    const settings = ui!.find((n) => n.props.role === 'radio' || n.type === 'button').find((n) => JSON.stringify(n.children.map((c) => c.text ?? c.children.map((d) => d.text))).includes('Settings'))!
    ;(settings.props.onClick as () => void)()
    await settle()
    await press('Show')
    expect(ui!.text()).toContain('The key is available on the server\'s own computer only.')
  })
})

describe('first run', () => {
  const local = { id: LOCAL_PROVIDER_ID, type: 'openai-compatible', preset: 'local-models', name: 'Local models', defaultModel: '' } as ProviderConfig
  const form = (api: AdfApi, onDone: (model?: string) => void) => {
    const props = { provider: local, isDefault: false, onUpdate: vi.fn(), onMakeDefault: vi.fn(), onClose: vi.fn(), onDone, requireDefaultModel: 'New agents start on this model.' }
    stubPanelWindow({ localModels: api.localModels })
    return mount(<LocalProviderForm {...(props as unknown as React.ComponentProps<typeof LocalProviderForm>)} />)
  }

  it('offers one model to download and waits for it; with a model, Done hands it over', async () => {
    const empty = fakeApi(machine({ engine: { status: 'not-installed', pinnedVersion: 'b1' } }))
    ui = form(empty.api, () => {})
    await settle()
    expect(button('Done').props.disabled).toBe(true)
    expect(ui.text()).not.toMatch(/API key|Base URL|Remove/)
    ;(ui.find((n) => n.type === 'button' && String(n.props['aria-label'] ?? '').startsWith('Download'))[0].props.onClick as () => void)()
    await settle()
    expect(empty.calls).toContainEqual(['model.download', { model: QWEN }])
    ui.unmount()

    const done = vi.fn()
    ui = form(fakeApi(machine({ models: [model()] })).api, done)
    await settle()
    await press('Done')
    expect(done).toHaveBeenCalledWith(QWEN)
  })
})

describe('the memory ring', () => {
  const hardware = { ...machine().hardware, usableBytes: 32 * GIB, limitBytes: 32 * GIB }
  const loaded = (gb: number, high = false) => machine({
    hardware, memory: { usedBytes: 40 * GIB, totalBytes: 64 * GIB, high }, models: [model({ status: 'loaded', memoryBytes: gb * GIB }), model({ id: 'b', name: 'Other' })],
  })
  const ring = () => ui!.find((n) => n.props['data-memory-pill'] !== undefined)[0]?.props

  it('shows what the models take of what they can', async () => {
    const { api } = fakeApi(loaded(24))
    show(<MemoryPill runtimeId="local" api={api} />)
    await settle()
    expect(ring()).toMatchObject({ 'data-memory-pill': 'normal', 'aria-label': 'Model memory: 24 GB of 32 GB' })
  })

  it('says what each model takes, and why it is amber', () => {
    expect(memoryTip(loaded(24))).toEqual(['Memory: 24 GB of 32 GB', 'Qwen4-35B-A3B: 24 GB', 'System: 40 GB of 64 GB'])
    expect(memoryTip(loaded(33)).at(-1)).toBe('Models take more than the memory limit.')
    expect(memoryTip(loaded(24, true)).at(-1)).toBe('The system is short of memory.')
    expect(memoryTip(machine({ models: [model()] }))).toEqual([])
    expect(memoryTip(null)).toEqual([])
  })

  it('Memory limit: empty is automatic, and a change asks for the catalog again', async () => {
    const { api, calls } = fakeApi(machine({ models: [model()] }))
    await openPage(api)
    await press('Settings')
    const input = ui!.find((n) => n.props['aria-label'] === 'Memory limit')[0]
    expect(input.props).toMatchObject({ value: '', placeholder: 'Automatic' })
    expect(ui!.text()).toContain('1 to 48 GB')
    await saveLocalModelsSettings(api, { memoryLimitGb: 24 })
    await settle()
    expect(calls).toContainEqual(['settings.update', { memoryLimitGb: 24 }])
  })
})

describe('the turn\'s status line', () => {
  it('names the local model that loads; other providers and phases stay', async () => {
    const { api, localModels } = fakeApi(machine({ models: [model({ status: 'loading' })] }))
    stubPanelWindow({ localModels: api.localModels })
    show(<><TurnPhase phase="Thinking…" model={{ provider: 'p1', model_id: 'm' }} /> <TurnPhase phase="Running fs_read" model={{ provider: LOCAL_PROVIDER_ID, model_id: QWEN }} /></>)
    await settle()
    expect(ui.text()).toBe('Thinking… Running fs_read')
    expect(localModels).not.toHaveBeenCalled()
    ui.rerender(<TurnPhase phase="Thinking…" model={{ provider: LOCAL_PROVIDER_ID, model_id: QWEN }} />)
    await settle()
    expect(ui.text()).toBe('Loading Qwen4-35B-A3B…')
  })

  it('says how far a compaction has read', async () => {
    const { api } = fakeApi(machine({ models: [model({ status: 'loaded', promptProgress: 0.4 })] }))
    stubPanelWindow({ localModels: api.localModels })
    show(<TurnPhase phase="Compacting…" model={{ provider: LOCAL_PROVIDER_ID, model_id: QWEN }} />)
    await settle()
    expect(ui.text()).toBe('Compacting · Reading the prompt… 40%')
  })
})

describe('the compaction point of a local model', () => {
  it('follows the model\'s context, says what was set, and leaves other providers alone', async () => {
    const { api } = fakeApi(machine({ models: [model({ status: 'loaded', context: 16384 })] }))
    stubPanelWindow({ localModels: api.localModels })
    let seen: ReturnType<typeof useCompactThreshold> | undefined
    const Probe = ({ fixed }: { fixed?: number }) => { seen = useCompactThreshold('main', fixed); return null }
    const using = (provider: string, compact_threshold?: number) =>
      useAgentStore.setState({ config: { model: { provider, model_id: QWEN }, context: { compact_threshold } } as unknown as AgentConfig })
    using(LOCAL_PROVIDER_ID)
    show(<Probe />)
    await settle()
    expect(seen).toMatchObject({ value: 12288 })
    expect(seen!.loweredFrom).toBeUndefined()
    // Instructions and tools that fill most of the context move the point up.
    ui.rerender(<Probe fixed={12000} />)
    expect(seen!.value).toBeGreaterThan(12288)
    using(LOCAL_PROVIDER_ID, 90000)
    await settle()
    expect(seen!.loweredFrom).toBe(90000)
    using('p1', 90000)
    await settle()
    expect(seen).toEqual({ value: 90000 })
    useAgentStore.setState(useAgentStore.getInitialState())
  })
})
