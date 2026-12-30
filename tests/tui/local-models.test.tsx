import React from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { App } from '../../src/main/tui/app/App'
import { createTheme } from '../../src/main/tui/app/theme'
import { DaemonClient } from '../../src/main/tui/api/client'
import { createTuiStore, type TuiStore } from '../../src/main/tui/state/store'
import { openWelcome } from '../../src/main/tui/setup/open'
import { AGENT_1_ID, startMockDaemon, type MockDaemon } from './fixtures/mock-daemon'
import { createAuthFetch } from './fixtures/auth-daemon'
import { createLocalModelsFetch } from './fixtures/local-models-daemon'
import { renderTui, type RenderedTui } from './fixtures/render'
import { GB, GEMMA, NEW_REPO, QWEN, fakeLocalModels, localModel, type FakeLocalModels } from '../unit/local-models/cli-fixture'

const KEY = { enter: '\r', esc: '\u001b', tab: '\t', ctrlS: '\u0013', down: '\u001b[B', up: '\u001b[A', left: '\u001b[D', right: '\u001b[C' }

let mock: MockDaemon | null = null
let store: TuiStore | null = null
let ui: RenderedTui | null = null

afterEach(async () => {
  ui?.unmount()
  ui = null
  store?.stop()
  store = null
  await mock?.close()
  mock = null
})

async function mount(fake: FakeLocalModels, onlyProvider = false): Promise<{ tui: RenderedTui; store: TuiStore }> {
  mock = await startMockDaemon({ stepMs: 5 })
  const auth = createAuthFetch({ signedIn: { chatgpt: false } }, fetch)
  store = createTuiStore({ client: new DaemonClient({ baseUrl: mock.url, fetch: createLocalModelsFetch(fake, auth.fetch, onlyProvider) }) })
  ui = renderTui(<App store={store} theme={createTheme({ mono: true })} />, { columns: 120, rows: 36 })
  await store.start()
  await ui.waitFor(() => store!.getState().selectedAgentId === AGENT_1_ID)
  return { tui: ui, store }
}

async function slash(tui: RenderedTui, text: string) {
  store!.actions.prefillPrompt('')
  await tui.waitFor(() => store!.getState().focus === 'input')
  await new Promise(resolve => setTimeout(resolve, 40))
  await tui.type(text)
  await tui.waitFor(text)
  await tui.press(KEY.enter)
}

const changes = (fake: FakeLocalModels) => fake.calls.filter(([op]) => op !== 'state' && !op.startsWith('catalog'))

describe('/models', () => {
  it('lists the models and loads, unloads and pauses them', async () => {
    const fake = fakeLocalModels()
    fake.state.models.push(localModel({ id: `${NEW_REPO}:Q4_K_M`, name: 'Phi 5', status: 'downloading', progress: { doneBytes: 1.5 * GB, totalBytes: 3 * GB, bytesPerSecond: 50e6 } }))
    const { tui } = await mount(fake)
    await slash(tui, '/models')
    const frame = await tui.waitFor('Qwen3 8B')
    expect(frame).toMatch(/Qwen3 8B Q4_K_M\s+not loaded\s+5 GB\s+32k/)
    expect(frame).toMatch(/gemma 4 12b Q8_0\s+loaded\s+12\.7 GB\s+32k\s+31\.4 tok\/s/)
    expect(frame).toMatch(/Phi 5 Q4_K_M\s+downloading 50%/)
    expect(frame).toContain('engine running')
    await tui.press(' ')
    await tui.press(KEY.down)
    await tui.waitFor('space unload')
    await tui.press(' ')
    await tui.press(KEY.down)
    await tui.waitFor('1.5 GB of 3 GB  50 MB/s')
    await tui.press('p')
    await tui.waitFor(() => changes(fake).length === 3)
    expect(changes(fake)).toEqual([['model.load', { model: QWEN }], ['model.unload', { model: GEMMA }], ['model.pause', { model: `${NEW_REPO}:Q4_K_M` }]])
  }, 15000)

  it('edits the options of a model, and names a wrong value', async () => {
    const fake = fakeLocalModels({ models: [localModel({ options: { kvCache: 'q8_0' } })] })
    const { tui } = await mount(fake)
    await slash(tui, '/models')
    await tui.waitFor('Qwen3 8B')
    await tui.press('e')
    await tui.waitFor('Options of Qwen3 8B')
    await tui.type('big')
    await tui.press(KEY.ctrlS)
    await tui.waitFor('Context: use a number of tokens')
    await tui.press('\u0015')
    await tui.type('64k')
    await tui.press(KEY.ctrlS)
    await tui.waitFor('Saved.')
    expect(changes(fake)).toEqual([['model.options', { model: QWEN, options: { context: 65536, kvCache: 'q8_0' } }]])
  }, 15000)

  it('deletes after a confirmation', async () => {
    const fake = fakeLocalModels({}, { 'model.delete': (args: { model: string }, f) => { f.state.models = f.state.models.filter(m => m.id !== args.model) } })
    const { tui } = await mount(fake)
    await slash(tui, '/models')
    await tui.waitFor('Qwen3 8B')
    await tui.press('d')
    await tui.waitFor(`Delete ${QWEN}`)
    await tui.press('y')
    await tui.waitFor(f => f.includes('Local models') && f.includes('gemma 4 12b') && !f.includes('Qwen3 8B Q4_K_M'))
    expect(changes(fake)).toEqual([['model.delete', { model: QWEN }]])
  }, 15000)

  it('says why an operation was refused', async () => {
    const { tui } = await mount(fakeLocalModels({}, { 'model.load': () => { throw new Error('Not enough memory for this model.') } }))
    await slash(tui, '/models')
    await tui.waitFor('Qwen3 8B')
    await tui.press(' ')
    await tui.waitFor('Not enough memory for this model.')
  }, 15000)

  it('finds a model, shows its files with their fit, and downloads one', async () => {
    const fake = fakeLocalModels({}, {
      'model.download': (args: { model: string }, f) => { f.state.models = [localModel({ id: args.model, name: 'Phi 5', status: 'downloading', progress: { doneBytes: 0.3 * GB, totalBytes: 3 * GB } })] },
    })
    const { tui } = await mount(fake)
    await slash(tui, '/models')
    await tui.waitFor('Qwen3 8B')
    await tui.press(KEY.right)
    expect(await tui.waitFor('Phi 5')).toMatch(/Phi 5\s+3 GB\s+fits\s+tools, vision/)
    await tui.type('phi')
    await tui.waitFor(() => fake.calls.some(([op]) => op === 'catalog.search'))
    expect(fake.calls.find(([op]) => op === 'catalog.search')).toEqual(['catalog.search', { query: 'phi' }])
    await tui.waitFor(NEW_REPO)
    await tui.press(KEY.enter)
    const files = await tui.waitFor('recommended')
    expect(files).toMatch(/F16\s+60 GB\s+too large\s+64 GB memory/)
    await tui.press(KEY.enter)
    await tui.waitFor('downloading 10%')
    expect(changes(fake)).toEqual([['model.download', { model: `${NEW_REPO}:Q4_K_M` }]])
  }, 15000)

  it('forgets the answer about a repository that was left', async () => {
    let answer = (): void => {}
    const late = new Promise<void>((_resolve, reject) => { answer = () => reject(new Error('Hugging Face does not answer.')) })
    const { tui } = await mount(fakeLocalModels({}, { 'catalog.detail': () => late }))
    await slash(tui, '/models')
    await tui.waitFor('Qwen3 8B')
    await tui.press(KEY.right)
    await tui.waitFor('Phi 5')
    await tui.press(KEY.enter)
    await new Promise(resolve => setTimeout(resolve, 60))
    await tui.press(KEY.esc)
    await tui.waitFor('Phi 5')
    await tui.press(KEY.right)
    await tui.waitFor('Apple M3 Pro')
    await tui.press('e')
    await tui.waitFor('Local model settings')
    answer()
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(tui.lastFrame()).toContain('Local model settings')
    expect(tui.lastFrame()).not.toContain('does not answer')
  }, 15000)

  it('saves only what was typed, also when the settings changed meanwhile', async () => {
    const fake = fakeLocalModels()
    const { tui } = await mount(fake)
    await slash(tui, '/models')
    await tui.waitFor('Qwen3 8B')
    await tui.press(KEY.right)
    await tui.press(KEY.right)
    await tui.waitFor('Apple M3 Pro')
    await tui.press('e')
    await tui.waitFor('Local model settings')
    const reads = fake.calls.length
    fake.state.settings.maxLoaded = 4
    await tui.waitFor(() => fake.calls.length > reads, 8000)
    await new Promise(resolve => setTimeout(resolve, 60))
    await tui.press(KEY.tab)
    await tui.press(KEY.tab)
    await tui.press(KEY.tab)
    await tui.press('\u0015')
    await tui.type('2')
    await tui.press(KEY.ctrlS)
    await tui.waitFor('Saved.')
    expect(changes(fake)).toEqual([['settings.update', { parallel: 2 }]])
  }, 20000)

  it('/models <words> searches, and the engine page changes the settings', async () => {
    const fake = fakeLocalModels({ foundFolders: [{ path: '/Users/me/.lmstudio/models', app: 'LM Studio', models: 2 }] })
    const { tui } = await mount(fake)
    await slash(tui, '/models small coder')
    await tui.waitFor(() => fake.calls.some(([op, args]) => op === 'catalog.search' && (args as { query: string }).query === 'small coder'))
    await tui.press(KEY.right)
    const page = await tui.waitFor('Apple M3 Pro')
    expect(page).toContain('b13663 running at http://127.0.0.1:11535/v1')
    await tui.press('f')
    await tui.waitFor(() => changes(fake).length === 1)
    await tui.press('e')
    await tui.waitFor('Local model settings')
    await tui.press(KEY.tab)
    await tui.press(KEY.tab)
    await tui.press('\u0015')
    await tui.type('2')
    await tui.press(KEY.ctrlS)
    await tui.waitFor('Saved.')
    expect(changes(fake)).toEqual([['settings.update', { folders: ['/Users/me/.lmstudio/models'] }], ['settings.update', { maxLoaded: 2 }]])
  }, 15000)
})

describe('the built-in provider', () => {
  it('cannot be removed, and /provider add leads to /models', async () => {
    const { tui, store } = await mount(fakeLocalModels())
    await slash(tui, '/provider remove local')
    await tui.waitFor('Local models is built in and cannot be removed.')
    await slash(tui, '/provider add local-models')
    await tui.waitFor(() => store.getState().overlays.some(o => o.kind === 'models'))
  }, 15000)

  it('counts in the welcome once a model is installed', async () => {
    const fake = fakeLocalModels({ models: [] })
    const { tui, store } = await mount(fake, true)
    openWelcome(store)
    await tui.waitFor('Connect a model')
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(tui.lastFrame()).not.toMatch(/✓ Connect a model/)
    await tui.press(KEY.esc)
    fake.state.models = [localModel()]
    openWelcome(store)
    await tui.waitFor(f => /✓ Connect a model/.test(f))
  }, 15000)

  it('lists the installed models in /model', async () => {
    const { tui } = await mount(fakeLocalModels())
    await slash(tui, '/model')
    await tui.waitFor('on this computer')
    await tui.press(KEY.up)
    await tui.press(KEY.enter)
    await tui.waitFor(f => f.includes(QWEN) && f.includes(GEMMA))
  }, 15000)
})
