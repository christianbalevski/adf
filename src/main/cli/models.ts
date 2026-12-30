/**
 * `adf models`: the models this computer runs itself, through the daemon's
 * /local-models routes. The daemon owns the engine and the downloads; a
 * command here starts one and can stop watching it at any time.
 */

import type {
  CatalogDetail, CatalogEntry, CatalogSort, LocalHardware, LocalModel, LocalModelOptions, LocalModelsCall, LocalModelsSettings, LocalModelsState,
} from '../../shared/types/local-models.types'
import {
  PENDING_TEXT, SETTING_KEYS, FIT_TEXT, engineText, features, fileSize, findModel, isInstalled, machineText, matching, memorySize, memoryText, modelStatus, optionRows,
  modelsProblem, percent, readSetting, repoAndQuant, speedText, tokenCount, transferText, withOption, type OptionKey, type SettingKey,
} from './models-text'

export const MODELS_HELP = [
  'adf models  (the models on this computer, the engine and the machine)',
  'adf models search [QUERY] [--sort trending|downloads|recent] [--page N]  (without QUERY: the recommended models)',
  'adf models show REPO  (its files, their size, and how each fits this computer)',
  'adf models download MODEL [--wait]  (OWNER/REPO:QUANT; without QUANT, the recommended one. Also continues a paused download)',
  'adf models pause MODEL',
  'adf models delete MODEL [--yes]',
  'adf models use AGENT MODEL  (the agent runs on this model from now on)',
  'adf models load|unload MODEL  (a model loads by itself when an agent needs it)',
  'adf models benchmark MODEL',
  'adf models options MODEL [--context 32k] [--kv-cache f16|q8_0|q4_0] [--speculative on|off] [--gpu-layers N]',
  '  [--vision on|off] [--keep-loaded on|off] [--set KEY=VALUE]... [--unset KEY]... [--reset]',
  '  auto as a value makes the option automatic again. --set takes any other llama-server option.',
  'adf models folders [add|remove PATH]  (more folders with GGUF files, read and never written to)',
  `adf models settings [KEY=VALUE ...]  (${SETTING_KEYS.join(', ')})`,
  'adf models engine [install [VERSION]|update [--yes]|start|stop|log|key]',
  'adf models token [remove]  (Hugging Face token, for models with a licence to accept; asked for or read from stdin)',
  'MODEL is an id from adf models, or a part of one that names only one model.',
].join('\n')

export interface ModelsDeps {
  call: LocalModelsCall
  /** Puts an agent on an installed model; the exit code. */
  setAgentModel(agent: string, model: string): Promise<number>
  stdout(text: string): void
  stderr(text: string): void
  /** Rewrites one line of the terminal; an empty text clears it. Absent when nobody watches. */
  progress?(line: string): void
  json: boolean
  /** One answer; `hidden` does not echo it. */
  ask(question: string, hidden?: boolean): Promise<string>
  confirm(question: string): Promise<boolean>
  table(headers: string[], rows: string[][]): string
  sleep(ms: number): Promise<void>
  onInterrupt(fn: () => void): () => void
  /** A folder as typed here, as the daemon has to read it. */
  path(folder: string): string
}

class UsageError extends Error {}

/** A command to copy. Repository, file and folder names are other people's text: one that a shell reads as more than a name is left out. */
function command(program: string, ...names: string[]): string {
  return [program, ...names.map(n => (/^[\w./:@+=,-]+$/.test(n) ? n : /["$`!%\p{C}]|\\$/u.test(n) ? '…' : `"${n}"`))].join(' ')
}

const POLL_MS = 500
/** Polls until a model that was asked for must be in the list. */
const START_POLLS = 20
const INTERRUPTED = 130

const SORTS: CatalogSort[] = ['trending', 'downloads', 'recent']

/** Takes `--name value` and `--name=value` out of `args`; a flag not named here is refused. */
function flags(args: string[], withValue: string[], alone: string[] = []): { rest: string[]; values: Array<[string, string]>; on: Set<string> } {
  const rest: string[] = []
  const values: Array<[string, string]> = []
  const on = new Set<string>()
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (!arg.startsWith('--')) { rest.push(arg); continue }
    const eq = arg.indexOf('=')
    const name = eq > 0 ? arg.slice(0, eq) : arg
    if (alone.includes(name) && eq < 0) on.add(name)
    else if (withValue.includes(name)) {
      const value = eq > 0 ? arg.slice(eq + 1) : args[++i]
      if (value === undefined) throw new UsageError(`${name} requires a value.`)
      values.push([name, value])
    } else throw new UsageError(`Unknown option ${arg}.`)
  }
  return { rest, values, on }
}

export async function runModels(argv: string[], deps: ModelsDeps): Promise<number> {
  const call = ((...args: Parameters<LocalModelsCall>) => deps.call(...args).catch((err: unknown) => { throw new Error(modelsProblem(err)) })) as LocalModelsCall
  try {
    return await dispatch(argv, { ...deps, call })
  } catch (err) {
    if (!(err instanceof UsageError)) throw err
    deps.stderr(`${err.message}\n\n${MODELS_HELP}\n`)
    return 2
  }
}

async function dispatch(argv: string[], deps: ModelsDeps): Promise<number> {
  const { call, json } = deps
  const [op = 'list', ...args] = argv
  const say = (text: string): void => { if (!json) deps.stdout(`${text}\n`) }
  /** The daemon's answer with --json, else the sentence. */
  const done = (answer: unknown, text: string): number => {
    deps.stdout(json ? `${JSON.stringify(answer, null, 2)}\n` : `${text}\n`)
    return 0
  }
  const one = (list: string[], what: string): string => {
    if (list.length !== 1) throw new UsageError(list.length ? `Name one ${what}.` : `Name the ${what}.`)
    return list[0]
  }
  const model = async (list: string[], whole = false): Promise<{ state: LocalModelsState; model: LocalModel }> => {
    const name = one(list, 'model')
    const state = await call('state')
    return { state, model: findModel(state.models, name, whole) }
  }

  switch (op) {
    case 'help':
    case '--help':
    case '-h':
      deps.stdout(`${MODELS_HELP}\n`)
      return 0
    case 'list': {
      if (args.length) throw new UsageError('adf models list takes no name.')
      const state = await call('state')
      return done(state, listText(state, deps))
    }
    case 'search': return search(args, deps)
    case 'show': {
      const detail = await call('catalog.detail', { repo: await catalogRepo(one(args, 'repository'), deps) })
      return done(detail, detailText(detail, deps))
    }
    case 'download': return download(args, deps)
    case 'pause': {
      const { model: m } = await model(args)
      const state = await call('model.pause', { model: m.id })
      return done(state, `Paused ${m.id}. Continue it with: ${command('adf models download', m.id)}`)
    }
    case 'delete': {
      const { rest, on } = flags(args, [], ['--yes'])
      // Nobody sees which model a part of a name meant when --yes skips the question.
      const { model: m } = await model(rest, on.has('--yes'))
      if (m.source === 'folder') throw new Error(`${m.id} is in a folder ADF only reads. Delete the file yourself: ${m.path ?? ''}`)
      if (!on.has('--yes') && !await deps.confirm(`Delete ${m.id}${m.sizeBytes ? ` (${fileSize(m.sizeBytes)})` : ''}? [y/N] `)) {
        deps.stderr('Nothing was deleted. --yes deletes without this question.\n')
        return 1
      }
      return done(await call('model.delete', { model: m.id }), `Deleted ${m.id}.`)
    }
    case 'use': {
      if (args.length !== 2) throw new UsageError('Name the agent and the model.')
      const { model: m } = await model(args.slice(1))
      if (!isInstalled(m)) throw new Error(`${m.id} is not downloaded yet (${modelStatus(m)}). Continue it with: ${command('adf models download', m.id)}`)
      return deps.setAgentModel(args[0], m.id)
    }
    case 'load': {
      const { state, model: m } = await model(args)
      const loadedBefore = state.models.filter(x => x.status === 'loaded' && x.id !== m.id).map(x => x.id)
      const end = await watch(deps, call('model.load', { model: m.id }), s => {
        const now = s.models.find(x => x.id === m.id)
        return now?.status === 'loading' ? `${m.name}  ${modelStatus(now)}` : null
      })
      if (end.interrupted) return stoppedWatching(deps, `${m.id} still loads.`)
      const now = end.state.models.find(x => x.id === m.id)
      if (now?.status !== 'loaded') throw new Error(`${m.id} did not load: ${now?.error ?? end.state.engine.error ?? 'no reason was given'}\nThe engine’s log: adf models engine log`)
      const left = loadedBefore.filter(id => end.state.models.find(x => x.id === id)?.status !== 'loaded')
      return done(end.state, [
        `Loaded ${m.id}${now.context ? `, context ${tokenCount(now.context)}` : ''}.`,
        ...left.map(id => `${id} left memory to make room.`),
      ].join('\n'))
    }
    case 'unload': {
      const { model: m } = await model(args)
      return done(await call('model.unload', { model: m.id }), `Unloaded ${m.id}.`)
    }
    case 'options': return options(args, deps)
    case 'benchmark': {
      const { model: m } = await model(args)
      if (!json) deps.stderr(`Measuring ${m.id}…\n`)
      const result = await call('model.benchmark', { model: m.id })
      return done(result, [
        `Writes ${speedText(result.tokensPerSecond)}, reads ${speedText(result.promptPerSecond)}.`,
        ...(result.withoutSpeculative ? [`Without speculative decoding it writes ${speedText(result.withoutSpeculative)}.`] : []),
      ].join('\n'))
    }
    case 'folders': return folders(args, deps)
    case 'settings': {
      const patch: Partial<LocalModelsSettings> = {}
      for (const arg of args) {
        const eq = arg.indexOf('=')
        const key = SETTING_KEYS.find(k => k.toLowerCase() === arg.slice(0, eq).toLowerCase())
        if (eq < 1 || !key) throw new UsageError(eq < 1 ? `Expected KEY=VALUE, not ${arg}.` : `Unknown setting ${arg.slice(0, eq)}. Settings: ${SETTING_KEYS.join(', ')}.`)
        Object.assign(patch, readSetting(key, arg.slice(eq + 1)))
      }
      if (patch.modelsDir) patch.modelsDir = deps.path(patch.modelsDir)
      const state = args.length ? await call('settings.update', patch) : await call('state')
      return done(state, settingsText(state, deps))
    }
    case 'engine': return engine(args, deps, say)
    case 'token': {
      if (args.length && (args.length > 1 || args[0] !== 'remove')) {
        throw new Error('A token given as an argument stays in the shell’s history. Run adf models token and paste it, or pipe it in.')
      }
      const token = args.length ? '' : (await deps.ask('Hugging Face token: ', true)).trim()
      if (!args.length && !token) throw new Error('No token was given. adf models token remove deletes the stored one.')
      return done(await call('token.set', { token }), token ? 'The token is stored.' : 'The token is removed.')
    }
    default:
      throw new UsageError(`Unknown command: adf models ${op}`)
  }
}

// ---- Lists --------------------------------------------------------------------

function listText(state: LocalModelsState, { table }: ModelsDeps): string {
  const { models, engine, hardware, foundFolders } = state
  const rows = models.map(m => [m.id, modelStatus(m), fileSize(m.sizeBytes), tokenCount(m.context), speedText(m.tokensPerSecond)])
  return [
    models.length
      ? table(['model', 'status', 'size', 'context', 'speed'], rows).trimEnd()
      : 'No models yet. adf models search lists recommended ones; adf models download gets one.',
    ...models.filter(m => m.error).map(m => `${m.id}: ${m.error}`),
    '',
    `Engine: ${engineText(engine)}`,
    ...(state.settings.enabled ? [] : ['Local models are off. Turn them on with: adf models settings enabled=on']),
    ...(engine.error ? [`  ${engine.error}`] : []),
    ...(engine.pending ? [`  ${PENDING_TEXT}`] : []),
    ...(engine.update ? [`Engine update: ${engine.update.version}${engine.update.tested ? '' : ' (not tested with this ADF release)'}. Install it with: adf models engine update`] : []),
    `Memory: ${memoryText(state)}`,
    `Machine: ${machineText(hardware)}`,
    ...foundFolders.map(f => `${f.app} has ${f.models} ${f.models === 1 ? 'model' : 'models'} here. Use them with: ${command('adf models folders add', f.path)}`),
  ].join('\n')
}

function entryRow(e: CatalogEntry): string[] {
  return [e.repo, fileSize(e.sizeBytes), e.fit ? FIT_TEXT[e.fit.verdict] : '', features(e.facts, e.vision), e.downloads === undefined ? '' : String(e.downloads), [e.gated ? 'licence to accept' : '', e.description ?? ''].filter(Boolean).join('. ')]
}

async function search(args: string[], deps: ModelsDeps): Promise<number> {
  const { rest, values } = flags(args, ['--sort', '--page'])
  const given = Object.fromEntries(values)
  const sort = given['--sort'] as CatalogSort | undefined
  if (sort && !SORTS.includes(sort)) throw new UsageError(`--sort takes ${SORTS.join(', ')}.`)
  const page = given['--page'] === undefined ? 1 : Number(given['--page'])
  if (!Number.isInteger(page) || page < 1) throw new UsageError('--page takes a whole number from 1.')
  const query = rest.join(' ')
  const tested = !query && !sort && page === 1
  let result = tested ? await deps.call('catalog.tested') : await deps.call('catalog.search', { ...(query && { query }), ...(sort && { sort }) })
  for (let i = 1; i < page && !tested; i++) {
    if (!result.cursor) { result = { entries: [] }; break }
    result = await deps.call('catalog.search', { ...(query && { query }), ...(sort && { sort }), cursor: result.cursor })
  }
  if (deps.json) { deps.stdout(`${JSON.stringify(result, null, 2)}\n`); return 0 }
  if (!result.entries.length) { deps.stdout('No models found.\n'); return 0 }
  deps.stdout(deps.table(['repository', 'size', 'fit', 'features', 'downloads', 'about'], result.entries.map(entryRow)))
  deps.stdout(tested
    ? '\nThese are recommended for agents. Download one with: adf models download REPOSITORY\nadf models search QUERY searches Hugging Face.\n'
    : `\nFiles and fit: adf models show REPOSITORY${result.cursor ? `\nMore: ${command('adf models search', ...rest)}${sort ? ` --sort ${sort}` : ''} --page ${page + 1}` : ''}\n`)
  return 0
}

function detailText(d: CatalogDetail, { table }: ModelsDeps): string {
  const f = d.facts
  const about = [
    f.parameterCount ? `${(f.parameterCount / 1e9).toFixed(1).replace(/\.0$/, '')}B parameters` : '',
    f.contextLength ? `context up to ${tokenCount(f.contextLength)}` : '',
    features(f, d.vision), d.sidecars.some(s => s !== 'mmproj') ? 'speculative decoding' : '', d.licence ? `licence ${d.licence}` : '',
  ].filter(Boolean).join(', ')
  return [
    `${d.name}  ${d.url}`,
    ...(d.description ? [d.description] : []),
    ...(about ? [about] : []),
    ...(d.gated ? ['Accept the licence on that page first, then store your token: adf models token'] : []),
    '',
    table(['model', 'size', 'fit', 'memory', ''], d.files.map(x => [x.model, fileSize(x.sizeBytes), FIT_TEXT[x.fit.verdict], x.fit.bytes ? memorySize(x.fit.bytes) : '', x.installed ? 'installed' : x.recommended ? 'recommended' : ''])).trimEnd(),
  ].join('\n')
}

// ---- Downloads ------------------------------------------------------------------

/** `owner/repo` as given, or the recommended repository a short name means. */
async function catalogRepo(wanted: string, deps: ModelsDeps): Promise<string> {
  const { repo } = repoAndQuant(wanted)
  if (repo.includes('/')) return repo
  const { entries } = await deps.call('catalog.tested')
  const found = matching(entries, repo, e => e.repo, e => [e.name])
  if (found.length === 1) return found[0].repo
  if (found.length > 1) throw new Error(`"${wanted}" names more than one recommended model:\n${found.map(e => `  ${e.repo}`).join('\n')}`)
  throw new Error(`No recommended model is called "${wanted}". Search Hugging Face with: ${command('adf models search', repo)}`)
}

/** The id to download, and what the person has to know about it. */
async function downloadTarget(wanted: string, state: LocalModelsState, deps: ModelsDeps): Promise<{ id: string; notes: string[]; installed?: true }> {
  const known = matching(state.models.filter(m => m.source === 'download'), wanted, m => m.id, m => [m.name, m.repo])
  const unfinished = known.filter(m => !isInstalled(m))
  if (unfinished.length === 1) return { id: unfinished[0].id, notes: [] }
  const exact = known.find(m => m.id === wanted)
  if (exact) return { id: exact.id, notes: [], installed: true }

  const { quant } = repoAndQuant(wanted)
  const detail = await deps.call('catalog.detail', { repo: await catalogRepo(wanted, deps) })
  const quants = detail.files.map(f => f.quant).join(', ')
  if (!detail.files.length) throw new Error(`${detail.repo} has no GGUF files. ADF runs GGUF models only.`)
  const file = quant
    ? detail.files.find(f => f.quant.toLowerCase() === quant.toLowerCase())
    : detail.files.find(f => f.recommended) ?? detail.files.find(f => f.model === detail.recommendedModel) ?? (detail.files.length === 1 ? detail.files[0] : undefined)
  if (!file) throw new Error(quant ? `${detail.repo} has no ${quant}. It has: ${quants}` : `Name one of its files: ${command('adf models download', `${detail.repo}:${detail.files[0].quant}`)}\nIt has: ${quants}`)
  if (file.installed) return { id: file.model, notes: [], installed: true }
  return {
    id: file.model,
    notes: [
      quant ? `${file.quant}, ${fileSize(file.sizeBytes)}.` : `${file.quant} is recommended for this computer, ${fileSize(file.sizeBytes)}. Others: adf models show ${detail.repo}`,
      ...(file.fit.verdict === 'too-large' ? [`It needs about ${memorySize(file.fit.bytes)}, and ${tooLittle(state.hardware)}: it may not load.`] : []),
      ...(file.fit.verdict === 'slow' ? [state.hardware.backend === 'cpu' ? 'It runs on the CPU, so answers are slow.' : 'Answers are slow: it does not fit the graphics card, and part of it runs on the CPU.'] : []),
    ],
  }
}

function tooLittle({ limitBytes, usableBytes }: LocalHardware): string {
  return limitBytes === undefined ? `this computer has ${memorySize(usableBytes)} for models` : `the memory limit is ${memorySize(limitBytes)}`
}

async function download(args: string[], deps: ModelsDeps): Promise<number> {
  const { rest, on } = flags(args, [], ['--wait'])
  if (rest.length !== 1) throw new UsageError('Name the model.')
  const before = await deps.call('state')
  const { id, notes, installed } = await downloadTarget(rest[0], before, deps)
  const finish = (state: LocalModelsState, text: string): number => {
    deps.stdout(deps.json ? `${JSON.stringify(state, null, 2)}\n` : `${text}\n`)
    return 0
  }
  if (installed) return finish(before, `${id} is already here.`)
  // Beside the result, so that --json and a pipe hold only that.
  deps.stderr(`${id}\n${notes.map(n => `${n}\n`).join('')}`)
  if (before.engine.status === 'not-installed') deps.stderr(`The engine is installed first${before.engine.downloadBytes ? ` (${fileSize(before.engine.downloadBytes)})` : ''}.\n`)
  const started = deps.call('model.download', { model: id })
  const pause = command('adf models pause', id)
  // Nobody watches a script's output: it goes on at once unless it asks to wait.
  if (!on.has('--wait') && (deps.json || !deps.progress)) return finish(await started, `The daemon downloads it. See it with: adf models\nPause it with: ${pause}`)

  let missing = 0
  const end = await watch(deps, started, s => {
    const now = s.models.find(m => m.id === id)
    if (s.engine.status === 'installing') return `Engine  ${transferText(s.engine.progress)}`
    if (!now) return missing++ < START_POLLS ? 'Starting' : null
    return now.status === 'downloading' ? transferText(now.progress) || 'Starting' : null
  })
  if (end.interrupted) return stoppedWatching(deps, `The daemon goes on with the download. Pause it with: ${pause}`)
  const now = end.state.models.find(m => m.id === id)
  if (now?.status === 'paused') throw new Error(`The download stopped${now.progress ? ` at ${percent(now.progress)}` : ''}${now.error ? `: ${now.error}` : '.'}\nContinue it with: ${command('adf models download', id)}`)
  if (!now || now.status === 'failed') throw new Error(`${id} was not downloaded: ${now?.error ?? end.state.engine.error ?? 'the daemon gave no reason. The engine’s log: adf models engine log'}`)
  return finish(end.state, `${id} is ready. Give it to an agent with: ${command('adf models use AGENT', id)}`)
}

/**
 * Waits for `request`, then until `line` has nothing more to say, and shows
 * each line in place. Ctrl-C ends the watching only: the daemon goes on.
 */
async function watch(deps: ModelsDeps, request: Promise<LocalModelsState>, line: (state: LocalModelsState) => string | null): Promise<{ state: LocalModelsState; interrupted: false } | { interrupted: true }> {
  let interrupted = false
  let interrupt = (): void => {}
  const interruption = new Promise<void>(resolve => { interrupt = resolve })
  const stop = deps.onInterrupt(() => { interrupted = true; interrupt() })
  let answer: LocalModelsState | undefined
  const answered = request.then(state => { answer = state })
  try {
    // A long request is answered when it is done: the state shows how far it is.
    while (!answer) {
      await Promise.race([answered, deps.sleep(POLL_MS), interruption])
      if (interrupted) return { interrupted }
      if (!answer) deps.progress?.(line(await deps.call('state')) ?? '')
    }
    for (let state = answer; ; state = await deps.call('state')) {
      const text = line(state)
      if (text === null) return { state, interrupted: false }
      deps.progress?.(text)
      await Promise.race([deps.sleep(POLL_MS), interruption])
      if (interrupted) return { interrupted }
    }
  } finally {
    answered.catch(() => {})
    deps.progress?.('')
    stop()
  }
}

function stoppedWatching(deps: ModelsDeps, text: string): number {
  deps.stderr(`${text}\n`)
  return INTERRUPTED
}

// ---- Options, folders, settings, engine --------------------------------------------

const OPTION_FLAGS: Record<string, OptionKey> = {
  '--context': 'context', '--kv-cache': 'kvCache', '--speculative': 'speculative',
  '--gpu-layers': 'gpuLayers', '--vision': 'vision', '--keep-loaded': 'keepLoaded',
}

async function options(args: string[], deps: ModelsDeps): Promise<number> {
  const { rest, values, on } = flags(args, [...Object.keys(OPTION_FLAGS), '--set', '--unset'], ['--reset'])
  if (rest.length !== 1) throw new UsageError('Name the model.')
  let state = await deps.call('state')
  const model = findModel(state.models, rest[0])
  if (values.length || on.has('--reset')) {
    let next: LocalModelOptions = on.has('--reset') ? {} : model.options
    for (const [flag, value] of values) {
      if (OPTION_FLAGS[flag]) { next = withOption(next, OPTION_FLAGS[flag], value); continue }
      const eq = value.indexOf('=')
      if (flag === '--set' && eq < 1) throw new UsageError(`--set takes KEY=VALUE, not ${value}.`)
      const key = (flag === '--set' ? value.slice(0, eq) : value).replace(/^--/, '')
      const others = (next.advanced ?? []).filter(a => a.key !== key)
      const { advanced: _, ...plain } = next
      const advanced = flag === '--set' ? [...others, { key, value: value.slice(eq + 1) }] : others
      next = { ...plain, ...(advanced.length && { advanced }) }
    }
    state = await deps.call('model.options', { model: model.id, options: next })
  }
  const now = state.models.find(m => m.id === model.id) ?? model
  if (deps.json) { deps.stdout(`${JSON.stringify(now, null, 2)}\n`); return 0 }
  deps.stdout(`${now.id}\n${deps.table(['option', 'value'], optionRows(now.options))}`)
  if (now.context) deps.stdout(`Context now: ${tokenCount(now.context)} tokens for each request.\n`)
  if (values.length && state.engine.pending) deps.stdout(`${PENDING_TEXT}\n`)
  else if (values.length && now.status === 'loaded') deps.stdout('The model reloads on its next request.\n')
  return 0
}

async function folders(args: string[], deps: ModelsDeps): Promise<number> {
  const [verb, folder, ...extra] = args
  let state = await deps.call('state')
  if (verb) {
    if ((verb !== 'add' && verb !== 'remove') || !folder || extra.length) throw new UsageError('Use folders add PATH or folders remove PATH.')
    const list = state.settings.folders
    // The path as it is listed also works: the daemon can be another computer.
    const path = list.includes(folder) ? folder : deps.path(folder)
    if (verb === 'add' && list.includes(path)) throw new Error(`${path} is already used.`)
    if (verb === 'remove' && !list.includes(path)) throw new Error(`${path} is not one of the folders. adf models folders lists them.`)
    state = await deps.call('settings.update', { folders: verb === 'add' ? [...list, path] : list.filter(f => f !== path) })
  }
  if (deps.json) { deps.stdout(`${JSON.stringify({ modelsDir: state.modelsDir, folders: state.settings.folders, foundFolders: state.foundFolders }, null, 2)}\n`); return 0 }
  deps.stdout([
    `Downloads: ${state.modelsDir}${state.freeDiskBytes === undefined ? '' : ` (${fileSize(state.freeDiskBytes)} free)`}`,
    ...state.settings.folders.map(f => `Folder: ${f}`),
    ...state.foundFolders.map(f => `Found: ${f.path} (${f.app}, ${f.models} ${f.models === 1 ? 'model' : 'models'}). Use it with: ${command('adf models folders add', f.path)}`),
  ].join('\n') + '\n')
  return 0
}

function settingsText(state: LocalModelsState, { table }: ModelsDeps): string {
  const s = state.settings
  const shown: Record<SettingKey, string> = {
    enabled: s.enabled ? 'on' : 'off', modelsDir: state.modelsDir, device: s.device, parallel: String(s.parallel),
    maxLoaded: String(s.maxLoaded), idleMinutes: s.idleMinutes ? String(s.idleMinutes) : '0 (never)', memoryLimitGb: s.memoryLimitGb ? String(s.memoryLimitGb) : 'auto', port: String(s.port),
  }
  const effect: Record<SettingKey, string> = {
    enabled: 'local models', modelsDir: 'where downloads are stored', device: 'auto, gpu or cpu', parallel: 'requests a model runs at the same time',
    maxLoaded: 'models in memory at the same time', idleMinutes: 'minutes without a request before a model leaves memory',
    memoryLimitGb: 'GB for all loaded models together, or auto', port: 'port of the engine’s server',
  }
  return [
    table(['setting', 'value', 'effect'], SETTING_KEYS.map(k => [k, shown[k], effect[k]])).trimEnd(),
    `Hugging Face token: ${state.hasHfToken ? 'stored' : 'none'}`,
    ...(state.engine.pending ? [PENDING_TEXT] : []),
  ].join('\n')
}

async function engine(args: string[], deps: ModelsDeps, say: (text: string) => void): Promise<number> {
  const { rest: [verb, version, ...extra], on } = flags(args, [], ['--yes'])
  if (extra.length || (version && verb !== 'install')) throw new UsageError('Too many words after adf models engine.')
  const answer = (state: LocalModelsState): number => {
    deps.stdout(deps.json ? `${JSON.stringify(state.engine, null, 2)}\n` : `Engine: ${engineText(state.engine)}\n`)
    if (!deps.json && state.engine.portTaken) deps.stdout(`Port ${state.settings.port} was in use, so the engine took another one.\n`)
    if (!deps.json && state.engine.update) deps.stdout(`Update: ${state.engine.update.version}. Install it with: adf models engine update\n`)
    if (!deps.json && state.engine.pending) deps.stdout(`${PENDING_TEXT}\n`)
    if (state.engine.error) deps.stderr(`${state.engine.error}\n`)
    return state.engine.status === 'failed' ? 1 : 0
  }
  const install = async (wanted?: string): Promise<number> => {
    const end = await watch(deps, deps.call('engine.install', wanted ? { version: wanted } : {}), s =>
      s.engine.status === 'installing' ? `Engine  ${transferText(s.engine.progress)}` : null)
    if (end.interrupted) return stoppedWatching(deps, 'The daemon goes on with the installation. See it with: adf models engine')
    const code = answer(end.state)
    return end.state.engine.error ? 1 : code
  }
  switch (verb) {
    case undefined: return answer(await deps.call('state'))
    case 'install': return install(version)
    case 'update': {
      const state = await deps.call('engine.check')
      const { update } = state.engine
      if (!update) {
        say(`${state.engine.version ?? state.engine.pinnedVersion} is the newest.`)
        if (deps.json) deps.stdout(`${JSON.stringify(state.engine, null, 2)}\n`)
        return 0
      }
      if (!update.tested && !on.has('--yes') && !await deps.confirm(`${update.version} is not tested with this ADF release. Install it (${fileSize(update.downloadBytes)})? [y/N] `)) {
        deps.stderr('Nothing was installed. --yes installs it without this question.\n')
        return 1
      }
      return install(update.version)
    }
    case 'start': return answer(await deps.call('engine.start'))
    case 'stop': return answer(await deps.call('engine.stop'))
    case 'log': {
      const { lines } = await deps.call('engine.log')
      deps.stdout(deps.json ? `${JSON.stringify({ lines }, null, 2)}\n` : lines.length ? `${lines.join('\n')}\n` : 'The log is empty.\n')
      return 0
    }
    case 'key': {
      const { url, key } = await deps.call('engine.key')
      deps.stdout(deps.json ? `${JSON.stringify({ url, key }, null, 2)}\n` : `URL: ${url}\nKey: ${key}\n`)
      return 0
    }
    default: throw new UsageError(`Unknown command: adf models engine ${verb}`)
  }
}
