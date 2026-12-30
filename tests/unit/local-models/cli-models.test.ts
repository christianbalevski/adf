/** `adf models` against an in-memory daemon. */
import { describe, expect, it } from 'vitest'
import { runCli } from '../../../src/main/cli'
import { runModels, type ModelsDeps } from '../../../src/main/cli/models'
import { repoAndQuant, transferText } from '../../../src/main/cli/models-text'
import type { LocalModelsState } from '../../../src/shared/types/local-models.types'
import { GB, GEMMA, NEW_REPO, QWEN, catalogDetail, fakeLocalModels, localModel, localState, type FakeLocalModels } from './cli-fixture'

function cli(fake: FakeLocalModels, over: Partial<ModelsDeps> = {}) {
  const out: string[] = []
  const err: string[] = []
  const lines: string[] = []
  const deps: ModelsDeps = {
    call: fake.call,
    setAgentModel: async () => 0,
    stdout: t => { out.push(t) },
    stderr: t => { err.push(t) },
    progress: t => { lines.push(t) },
    json: false,
    ask: async () => '',
    confirm: async () => false,
    table: (headers, rows) => `${[headers, ...rows].map(r => r.join(' | ')).join('\n')}\n`,
    // After every pending promise: an answer that is there always comes before the next poll.
    sleep: () => new Promise(resolve => setImmediate(resolve)),
    onInterrupt: () => () => {},
    path: folder => folder,
    ...over,
  }
  return { run: (...args: string[]) => runModels(args, deps), out: () => out.join(''), err: () => err.join(''), lines }
}

const PHI = `${NEW_REPO}:Q4_K_M`
const change = (fake: FakeLocalModels) => fake.calls.filter(([op]) => op !== 'state' && !op.startsWith('catalog'))

describe('adf models', () => {
  it('lists the models, the engine and the machine', async () => {
    const t = cli(fakeLocalModels({ foundFolders: [{ path: '/Users/me/.lmstudio/models', app: 'LM Studio', models: 2 }] }))
    expect(await t.run()).toBe(0)
    expect(t.out()).toContain(`${QWEN} | not loaded | 5 GB | 32k | `)
    expect(t.out()).toContain(`${GEMMA} | loaded | 12.7 GB | 32k | 31.4 tok/s`)
    expect(t.out()).toContain('Engine: b13663 running at http://127.0.0.1:11535/v1')
    expect(t.out()).toContain('Machine: Apple M3 Pro, 36 GB memory, Metal, 27 GB for models')
    expect(t.out()).toContain('LM Studio has 2 models here. Use them with: adf models folders add /Users/me/.lmstudio/models')
  })

  it('says that changed settings wait for the current request', async () => {
    const waits = 'The new settings apply when the current request ends.'
    const fake = fakeLocalModels({ engine: { status: 'running', version: 'b13663', pinnedVersion: 'b13663', pending: true } })
    for (const args of [['list'], ['engine'], ['settings', 'parallel=2'], ['options', 'gemma', '--context', '64k']]) {
      const t = cli(fake)
      expect(await t.run(...args)).toBe(0)
      expect(t.out()).toContain(waits)
      expect(t.out()).not.toContain('reloads on its next request')
    }
  })

  it('says what to do when there is no model', async () => {
    const t = cli(fakeLocalModels({ models: [], engine: { status: 'not-installed', pinnedVersion: 'b13663', downloadBytes: 40e6 } }))
    await t.run()
    expect(t.out()).toContain('No models yet.')
    expect(t.out()).toContain('Engine: not installed (40 MB); the first download installs it')
  })

  it('takes a part of a name when it means one model', async () => {
    const fake = fakeLocalModels()
    const t = cli(fake)
    expect(await t.run('unload', 'gemma')).toBe(0)
    expect(change(fake)).toEqual([['model.unload', { model: GEMMA }]])
    await expect(t.run('unload', 'gguf')).rejects.toThrow(/names more than one model:[\s\S]*Qwen3[\s\S]*gemma/)
    await expect(t.run('unload', 'llama')).rejects.toThrow(/No model "llama" here/)
  })

  it('refuses unknown commands and options with the usage', async () => {
    const t = cli(fakeLocalModels())
    expect(await t.run('fetch')).toBe(2)
    expect(await t.run('options', 'gemma', '--temperature', '1')).toBe(2)
    expect(t.err()).toContain('Unknown command: adf models fetch')
    expect(t.err()).toContain('Unknown option --temperature.')
    expect(t.err()).toContain('adf models download MODEL')
  })
})

describe('adf models search and show', () => {
  it('lists the tested models without a query, and searches with one', async () => {
    const fake = fakeLocalModels()
    const t = cli(fake)
    await t.run('search')
    expect(t.out()).toContain(`${NEW_REPO} | 3 GB | fits | tools, vision |  | Small and quick.`)
    await t.run('search', 'small', 'coder', '--sort', 'recent', '--page', '2')
    expect(fake.calls).toEqual([
      ['catalog.tested', undefined],
      ['catalog.search', { query: 'small coder', sort: 'recent' }],
      ['catalog.search', { query: 'small coder', sort: 'recent', cursor: 'next' }],
    ])
    expect(t.out()).toContain('More: adf models search small coder --sort recent --page 3')
  })

  it('shows the files of a repository, from its page address too', async () => {
    const fake = fakeLocalModels()
    const t = cli(fake)
    await t.run('show', `https://huggingface.co/${NEW_REPO}/tree/main`)
    expect(fake.calls).toEqual([['catalog.detail', { repo: NEW_REPO }]])
    expect(t.out()).toContain(`${PHI} | 3 GB | fits | 4 GB | recommended`)
    expect(t.out()).toContain('4B parameters, context up to 128k, tools, vision')
    expect(repoAndQuant('hf.co/a/b:Q4_0')).toEqual({ repo: 'a/b', quant: 'Q4_0' })
  })
})

describe('adf models download', () => {
  /** A daemon whose download moves one step at each read of the state. */
  const downloading = (steps: Array<Partial<LocalModelsState> | (() => void)>) => {
    const queue = [...steps]
    return fakeLocalModels({ models: [] }, {
      state: (_args, fake) => {
        if (!fake.calls.some(([op]) => op === 'model.download')) return
        const next = queue.shift()
        if (typeof next === 'function') next()
        else if (next) fake.state = { ...fake.state, ...next }
      },
    })
  }
  const at = (doneBytes: number) => ({ models: [localModel({ id: PHI, status: 'downloading', progress: { doneBytes, totalBytes: 3 * GB, bytesPerSecond: 50e6 } })] })

  it('takes the recommended file of a repository, says so, and shows the progress', async () => {
    const fake = downloading([
      { engine: { status: 'installing', pinnedVersion: 'b1', progress: { doneBytes: 10e6, totalBytes: 40e6 } } },
      { engine: { status: 'running', pinnedVersion: 'b1' } }, at(1.5 * GB), { models: [localModel({ id: PHI })] },
    ])
    const t = cli(fake)
    expect(await t.run('download', 'phi 5')).toBe(0)
    expect(change(fake)).toEqual([['model.download', { model: PHI }]])
    expect(t.err()).toContain('Q4_K_M is recommended for this computer, 3 GB.')
    expect(t.lines).toEqual(['Starting', 'Engine  25%  10 MB of 40 MB', 'Starting', '50%  1.5 GB of 3 GB  50 MB/s  less than a minute left', ''])
    expect(t.out()).toBe(`${PHI} is ready. Give it to an agent with: adf models use AGENT ${PHI}\n`)
  })

  it('Ctrl-C leaves the download running and says so', async () => {
    let interrupt = (): void => {}
    const fake = downloading([at(1 * GB), () => interrupt(), {}])
    const t = cli(fake, { onInterrupt: fn => { interrupt = fn; return () => {} } })
    expect(await t.run('download', PHI)).toBe(130)
    expect(t.err()).toContain(`The daemon goes on with the download. Pause it with: adf models pause ${PHI}`)
    expect(change(fake)).toEqual([['model.download', { model: PHI }]])
    expect(t.lines.at(-1)).toBe('')
  })

  it('without a terminal goes on at once, and waits with --wait', async () => {
    const quick = cli(downloading([at(1)]), { progress: undefined })
    expect(await quick.run('download', PHI)).toBe(0)
    expect(quick.out()).toContain('The daemon downloads it.')
    const waits = cli(downloading([at(1), at(2 * GB), { models: [localModel({ id: PHI })] }]), { progress: undefined, json: true })
    expect(await waits.run('download', PHI, '--wait')).toBe(0)
    expect((JSON.parse(waits.out()) as LocalModelsState).models[0].status).toBe('unloaded')
  })

  it('warns before a file this computer has too little memory for', async () => {
    const t = cli(fakeLocalModels({ models: [] }), { progress: undefined })
    await t.run('download', `${NEW_REPO}:f16`)
    expect(t.err()).toContain('It needs about 64 GB, and this computer has 27 GB for models: it may not load.')
  })

  it('names the files when the asked one is not there', async () => {
    await expect(cli(fakeLocalModels()).run('download', `${NEW_REPO}:Q2_K`)).rejects.toThrow(`${NEW_REPO} has no Q2_K. It has: Q4_K_M, F16`)
  })

  it('continues a paused download without asking the catalog', async () => {
    const fake = fakeLocalModels({ models: [localModel({ id: PHI, name: 'Phi 5', repo: NEW_REPO, status: 'paused' })] })
    const t = cli(fake, { progress: undefined })
    await t.run('download', 'phi')
    expect(fake.calls.map(([op]) => op)).toEqual(['state', 'model.download'])
  })

  it('fails with the reason when the download stops', async () => {
    const t = cli(downloading([at(1.5 * GB), { models: [localModel({ id: PHI, status: 'paused', error: 'the connection ended', progress: { doneBytes: 1.5 * GB, totalBytes: 3 * GB } })] }]))
    await expect(t.run('download', PHI)).rejects.toThrow('The download stopped at 50%: the connection ended')
  })

  it('does nothing for a model that is here', async () => {
    const fake = fakeLocalModels({}, { 'catalog.detail': () => ({ ...catalogDetail, files: [{ ...catalogDetail.files[0], installed: true }] }) })
    const t = cli(fake)
    await t.run('download', QWEN)
    await t.run('download', NEW_REPO)
    expect(change(fake)).toEqual([])
    expect(t.out()).toBe(`${QWEN} is already here.\n${PHI} is already here.\n`)
  })

  it('writes what is left of a long transfer in hours', () => {
    expect(transferText({ doneBytes: 0, totalBytes: 100 * GB, bytesPerSecond: 10e6 })).toBe('0%  0 MB of 100 GB  10 MB/s  3 h left')
  })
})

describe('changes', () => {
  it('deletes only after a yes, and no file of a folder', async () => {
    const fake = fakeLocalModels()
    const t = cli(fake)
    expect(await t.run('delete', 'gemma')).toBe(1)
    expect(change(fake)).toEqual([])
    await expect(t.run('delete', 'gemma', '--yes')).rejects.toThrow('No model "gemma" here')
    expect(change(fake)).toEqual([])
    expect(await t.run('delete', 'gemma 4 12b', '--yes')).toBe(0)
    expect(change(fake)).toEqual([['model.delete', { model: GEMMA }]])
    const folder = cli(fakeLocalModels({ models: [localModel({ source: 'folder', path: '/Users/me/m.gguf' })] }))
    await expect(folder.run('delete', 'qwen3 8b', '--yes')).rejects.toThrow('Delete the file yourself: /Users/me/m.gguf')
  })

  it('never takes one model for another with a longer name', async () => {
    const other = localModel({ id: 'org-1/X-GGUF:Q6_K_L', name: 'X', repo: 'org-1/X-GGUF', quant: 'Q6_K_L', status: 'paused' })
    for (const args of [['org-1/X-GGUF:Q6_K', '--yes'], ['org-1/X-GGUF:Q6_K'], ['', '--yes'], [' ']]) {
      const fake = fakeLocalModels({ models: [other] })
      await expect(cli(fake).run('delete', ...args)).rejects.toThrow('No model')
      expect(change(fake)).toEqual([])
    }
    const fake = fakeLocalModels({ models: [other] })
    await cli(fake).run('download', 'org-1/X-GGUF:Q6_K').catch(() => {})
    expect(change(fake)).not.toContainEqual(['model.download', { model: other.id }])
  })

  it('shows the memory in use, and sets its limit', async () => {
    const hardware = { ...localState().hardware, usableBytes: 20 * 2 ** 30, limitBytes: 20 * 2 ** 30 }
    const fake = fakeLocalModels({ hardware, memory: { usedBytes: 30 * 2 ** 30, totalBytes: 36 * 2 ** 30, high: false } })
    fake.state.models[1].memoryBytes = 14 * 2 ** 30
    const t = cli(fake)
    await t.run('list')
    expect(t.out()).toContain('Memory: models 14 GB of 20 GB, system 30 GB of 36 GB\n')
    for (const [typed, saved] of [['64', 64], ['64gb', 64], ['auto', 0]] as const) {
      await t.run('settings', `memoryLimitGb=${typed}`)
      expect(change(fake).at(-1)).toEqual(['settings.update', { memoryLimitGb: saved }])
    }
    await expect(t.run('settings', 'memoryLimitGb=lots')).rejects.toThrow('use a whole number')
  })

  it('use passes on what the agent routes say', async () => {
    const missing = Object.assign(new Error('Unknown agent "agent-9"'), { status: 404, body: { error: 'x' } })
    const t = cli(fakeLocalModels(), { setAgentModel: async () => { throw missing } })
    await expect(t.run('use', 'agent-9', 'gemma')).rejects.toThrow('Unknown agent "agent-9"')
  })

  it('load waits for the model, and says which one left memory', async () => {
    const fake = fakeLocalModels({}, {
      'model.load': (_a, f) => { f.state.models[0] = localModel({ status: 'loading', loadProgress: 0.4 }) },
      state: (_a, f) => { if (f.calls.length > 1) f.state = localState({ models: [localModel({ status: 'loaded' }), localModel({ id: GEMMA, status: 'unloaded' })] }) },
    })
    const t = cli(fake)
    expect(await t.run('load', 'qwen')).toBe(0)
    expect(t.lines[0]).toBe('Qwen3 8B  loading 40%')
    expect(t.out()).toBe(`Loaded ${QWEN}, context 32k.\n${GEMMA} left memory to make room.\n`)
  })

  it('load fails with the engine’s reason', async () => {
    const t = cli(fakeLocalModels({}, { 'model.load': (_a, f) => { f.state.models[0] = localModel({ status: 'failed', error: 'not enough memory' }) } }))
    await expect(t.run('load', 'qwen')).rejects.toThrow('did not load: not enough memory')
  })

  it('options change what is named and keep the rest', async () => {
    const fake = fakeLocalModels({ models: [localModel({ options: { context: 8192, vision: false, advanced: [{ key: 'top-k', value: '20' }] } })] })
    const t = cli(fake)
    await t.run('options', 'qwen', '--context', '64k', '--kv-cache=q8_0', '--speculative', 'on', '--vision', 'auto', '--gpu-layers', '20', '--set', 'batch-size=1024', '--unset', 'top-k')
    await t.run('options', 'qwen', '--reset', '--keep-loaded', 'on')
    await t.run('options', 'qwen')
    expect(change(fake)).toEqual([
      ['model.options', { model: QWEN, options: { context: 65536, kvCache: 'q8_0', speculative: true, gpuLayers: 20, advanced: [{ key: 'batch-size', value: '1024' }] } }],
      ['model.options', { model: QWEN, options: { keepLoaded: true } }],
    ])
    expect(t.out()).toContain('Context | 8k')
    await expect(t.run('options', 'qwen', '--context', 'big')).rejects.toThrow('Context: use a number of tokens')
    await expect(t.run('options', 'qwen', '--kv-cache', 'f32')).rejects.toThrow('KV cache: use f16, q8_0, q4_0 or auto.')
  })

  it('settings change what is named', async () => {
    const fake = fakeLocalModels()
    const t = cli(fake, { path: f => `/abs/${f}` })
    await t.run('settings', 'idleMinutes=0', 'device=cpu', 'modelsDir=models', 'enabled=off')
    expect(change(fake)).toEqual([['settings.update', { idleMinutes: 0, device: 'cpu', modelsDir: '/abs/models', enabled: false }]])
    expect(await t.run('settings', 'color=red')).toBe(2)
    await expect(t.run('settings', 'port=70000')).rejects.toThrow('port')
    await expect(t.run('settings', 'parallel=0')).rejects.toThrow('parallel: use a whole number, at least 1.')
  })

  it('folders adds and removes one', async () => {
    const fake = fakeLocalModels({ settings: { ...localState().settings, folders: ['/a'] } })
    const t = cli(fake)
    await t.run('folders', 'add', '/b')
    await t.run('folders', 'remove', '/a')
    expect(change(fake)).toEqual([['settings.update', { folders: ['/a', '/b'] }], ['settings.update', { folders: [] }]])
    await expect(t.run('folders', 'remove', '/c')).rejects.toThrow('/c is not one of the folders.')
  })

  it('engine update asks before a build that is not tested', async () => {
    const engine = { status: 'running' as const, version: 'b1', pinnedVersion: 'b1', update: { version: 'b2', tested: false, downloadBytes: 40e6 } }
    const fake = fakeLocalModels({ engine })
    const t = cli(fake)
    expect(await t.run('engine', 'update')).toBe(1)
    expect(change(fake)).toEqual([['engine.check', undefined]])
    expect(await t.run('engine', 'update', '--yes')).toBe(0)
    expect(change(fake).at(-1)).toEqual(['engine.install', { version: 'b2' }])
  })

  it('a token is asked for, and refused as an argument', async () => {
    const fake = fakeLocalModels()
    const asked: unknown[] = []
    const t = cli(fake, { ask: async (question, hidden) => { asked.push([question, hidden]); return ' hf_test \n' } })
    await t.run('token')
    await expect(t.run('token', 'hf_secret')).rejects.toThrow('stays in the shell’s history')
    await t.run('token', 'remove')
    expect(asked).toEqual([['Hugging Face token: ', true]])
    expect(change(fake)).toEqual([['token.set', { token: 'hf_test' }], ['token.set', { token: '' }]])
    expect(t.out()).not.toContain('hf_')
  })

  it('leaves a path a shell would read out of the command to copy', async () => {
    const t = cli(fakeLocalModels({ foundFolders: [{ path: '/a$(x)', app: 'LM Studio', models: 1 }] }))
    await t.run()
    expect(t.out()).toContain('adf models folders add …')
  })
})

describe('through adf', () => {
  const io = (answer: (method: string, url: URL, body: unknown) => unknown) => {
    const out: string[] = []
    const err: string[] = []
    const seen: string[] = []
    return {
      seen, out: () => out.join(''), err: () => err.join(''),
      io: {
        fetch: (async (input: string, init?: RequestInit) => {
          const url = new URL(input)
          seen.push(`${init?.method ?? 'GET'} ${url.pathname}${url.search}${init?.body ? ` ${String(init.body)}` : ''}`)
          const result = answer(init?.method ?? 'GET', url, init?.body ? JSON.parse(String(init.body)) : undefined)
          return result instanceof Response ? result : new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } })
        }) as typeof fetch,
        stdout: (t: string) => { out.push(t) }, stderr: (t: string) => { err.push(t) }, env: { ADF_DAEMON_TOKEN: 'test' },
      },
    }
  }

  it('uses the routes of the contract', async () => {
    const t = io(() => localState())
    expect(await runCli(['models', 'delete', GEMMA, '--yes'], t.io)).toBe(0)
    expect(await runCli(['models', 'settings', 'port=1234', '--json'], t.io)).toBe(0)
    expect(t.seen).toEqual([
      'GET /local-models', `DELETE /local-models/models?model=${encodeURIComponent(GEMMA)}`, 'PATCH /local-models/settings {"port":1234}',
    ])
    expect(t.out()).toContain('"hasHfToken": false')
  })

  it('helps without a daemon', async () => {
    const t = io(() => { throw new Error('asked the daemon') })
    expect(await runCli(['models', 'help'], t.io)).toBe(0)
    expect(await runCli(['models', 'dleete'], t.io)).toBe(2)
    expect(t.seen).toEqual([])
  })

  it('puts an agent on a model, and says when it is not in effect', async () => {
    const t = io((method, url) => {
      if (url.pathname === '/local-models') return localState()
      if (method === 'GET') return { revision: 7, config: { name: 'agent-1', model: { provider: 'x', model_id: 'y', temperature: 1 } } }
      return { revision: 8, config: {} }
    })
    expect(await runCli(['models', 'use', 'agent-1', 'gemma'], t.io)).toBe(0)
    expect(t.seen.at(-1)).toBe(`PUT /agents/agent-1/config?baseRevision=7 {"name":"agent-1","model":{"provider":"local","model_id":"${GEMMA}","temperature":1}}`)
    expect(t.out()).toBe(`agent-1 now runs on ${GEMMA}.\n`)
  })

  it('says when the daemon is too old', async () => {
    const t = io(() => new Response(JSON.stringify({ error: 'Not Found', message: 'Route GET:/local-models not found' }), { status: 404 }))
    expect(await runCli(['models'], t.io)).toBe(1)
    expect(t.err()).toContain('Update ADF where the daemon runs')
  })
})
