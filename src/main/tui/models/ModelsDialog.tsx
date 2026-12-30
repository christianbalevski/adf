// /models: the models this computer runs itself. Installed (load, options,
// delete, use for the selected agent), Find (the recommended models, or a search
// of Hugging Face; Enter shows the files and downloads one) and Engine (its
// state and the settings). The daemon does the work: closing the dialog stops
// nothing.

import { useCallback, useEffect, useRef, useState } from 'react'
import { Box, Text, usePaste } from 'ink'
import { useTheme } from '../app/theme'
import { useKeys } from '../app/keys'
import { useStore } from '../state/store'
import { useViewState } from '../state/hooks'
import { List } from '../ui/List'
import { Modal } from '../ui/Modal'
import { Spinner } from '../ui/Spinner'
import { TabStrip } from '../ui/Tabs'
import type { KeyHintSpec } from '../ui/KeyHint'
import { fit, truncate, wrapText } from '../ui/text'
import { MAIN_LOOP } from '../api/types'
import { applyModel } from '../views/inspect/model-picker'
import type { OverlayProps } from '../views/types'
import * as textNs from '../../cli/models-text'
import * as typesNs from '../../../shared/types/local-models.types'
import type {
  CatalogDetail, CatalogEntry, CatalogFile, FitVerdict, LocalModel, LocalModelsArgs, LocalModelsOp, LocalModelsResult, LocalModelsState,
} from '../../../shared/types/local-models.types'
import { cjs } from '../interop'
import { MODELS_DATA, MODELS_STATE, MODELS_TABS, type ModelsViewState } from './open'
import { OptionsForm, SettingsForm, type SettingsChange } from './forms'

const { FIT_TEXT, PENDING_TEXT, engineText, features, fileSize, isInstalled, machineText, memorySize, memoryText, modelStatus, modelsProblem, speedText, tokenCount, transferText } = cjs(textNs)
const { LOCAL_PROVIDER_ID } = cjs(typesNs)

const BUSY_POLL_MS = 1000
const IDLE_POLL_MS = 5000
const SEARCH_DELAY_MS = 400
const NO_VIEW: ModelsViewState = { tab: 'installed', query: '' }

type Step = { kind: 'options'; model: LocalModel } | { kind: 'repo'; entry: CatalogEntry; detail: CatalogDetail | null } | { kind: 'settings' }

const isBusy = (s: LocalModelsState): boolean =>
  s.engine.status === 'installing' || s.engine.status === 'starting' || s.models.some(m => m.status === 'downloading' || m.status === 'loading')

export function ModelsDialog({ close, width, height }: OverlayProps) {
  const theme = useTheme()
  const store = useStore()
  const [view, setView] = useViewState<ModelsViewState>(MODELS_STATE, NO_VIEW)
  const [state, setState] = useViewState<LocalModelsState | null>(MODELS_DATA, null)
  const [step, setStep] = useState<Step | null>(null)
  const [index, setIndex] = useState(0)
  const [entries, setEntries] = useState<CatalogEntry[] | null>(null)
  const [note, setNote] = useState<{ text: string; failed: boolean } | null>(null)
  const [working, setWorking] = useState<string | null>(null)
  const alive = useRef(true)
  useEffect(() => () => { alive.current = false }, [])

  const dialogWidth = Math.max(50, Math.min(width - 4, 100))
  const inner = dialogWidth - 4
  const listHeight = Math.max(3, Math.min(14, height - 13))
  const agentId = store.getState().selectedAgentId
  const agent = agentId ? store.getState().agents[agentId]?.summary : undefined

  /** Said in the dialog, or as a toast once it is closed. */
  const say = useCallback((text: string, failed = false) => {
    if (alive.current) setNote({ text, failed })
    else store.actions.toast(text, failed ? 'error' : 'success')
  }, [store])

  /** One operation; its failure is said, and the answer is undefined. */
  const run = useCallback(async <Op extends LocalModelsOp>(label: string, op: Op, args?: LocalModelsArgs<Op>): Promise<LocalModelsResult<Op> | undefined> => {
    if (alive.current) { setWorking(label); setNote(null) }
    try {
      return await (store.client.localModels as (op: Op, args?: LocalModelsArgs<Op>) => Promise<LocalModelsResult<Op>>)(op, args)
    } catch (err) {
      say(modelsProblem(err), true)
      return undefined
    } finally {
      if (alive.current) setWorking(null)
    }
  }, [store, say])

  const change = async (label: string, op: Exclude<LocalModelsOp, 'engine.log' | 'engine.key' | `catalog.${string}` | 'model.benchmark'>, args?: LocalModelsArgs<LocalModelsOp>): Promise<LocalModelsState | undefined> => {
    const next = await run(label, op, args as never)
    if (next) setState(next)
    return next
  }

  // The state, more often while something moves.
  const busy = !!state && (isBusy(state) || !!working)
  useEffect(() => {
    let live = true
    const read = () => store.client.localModels('state').then(
      next => { if (live) setState(next) },
      err => { if (live) setNote({ text: modelsProblem(err), failed: true }) },
    )
    void read()
    const timer = setInterval(() => { void read() }, busy ? BUSY_POLL_MS : IDLE_POLL_MS)
    return () => { live = false; clearInterval(timer) }
  }, [store, busy, setState])

  // Find: the recommended models at once, a search when the typing stops.
  const { tab, query } = view
  useEffect(() => {
    if (tab !== 'find') return
    let live = true
    setEntries(null)
    const timer = setTimeout(() => {
      const words = query.trim()
      const page = words ? store.client.localModels('catalog.search', { query: words }) : store.client.localModels('catalog.tested')
      page.then(
        p => { if (live) { setEntries(p.entries); setNote(null) } },
        err => { if (live) { setEntries([]); setNote({ text: modelsProblem(err), failed: true }) } },
      )
    }, query ? SEARCH_DELAY_MS : 0)
    return () => { live = false; clearTimeout(timer) }
  }, [store, tab, query])

  // The files of the repository that is open. An answer after it was left changes nothing.
  const opening = step?.kind === 'repo' && !step.detail ? step.entry : null
  useEffect(() => {
    if (!opening) return
    let live = true
    store.client.localModels('catalog.detail', { repo: opening.repo }).then(
      detail => { if (live) { setStep({ kind: 'repo', entry: opening, detail }); setIndex(Math.max(0, detail.files.findIndex(f => f.recommended))) } },
      err => { if (live) { setStep(null); setNote({ text: modelsProblem(err), failed: true }) } },
    )
    return () => { live = false }
  }, [store, opening])

  const show = (next: Partial<ModelsViewState>) => { setView({ ...view, ...next }); setIndex(0); setNote(null) }

  const openRepo = (entry: CatalogEntry) => {
    setStep({ kind: 'repo', entry, detail: null })
    setNote(null)
  }

  const download = async (model: string) => {
    setStep(null)
    show({ tab: 'installed' })
    if (await change('Starting the download', 'model.download', { model })) say(`The daemon downloads ${model}. Closing this does not stop it.`)
  }

  const use = (model: LocalModel) => {
    if (!isInstalled(model)) { say(`${model.name} is not downloaded yet.`, true); return }
    if (!agentId) { say('Select an agent first: /agent', true); return }
    const loop = store.getState().selectedLoop[agentId] ?? MAIN_LOOP
    close()
    void applyModel(store, agentId, loop, { provider: LOCAL_PROVIDER_ID, model: model.id })
  }

  const remove = async (model: LocalModel) => {
    if (model.source === 'folder') { say(`ADF only reads this folder. Delete the file yourself: ${model.path ?? ''}`, true); return }
    const ok = await store.actions.confirm({ title: `Delete ${model.name}`, message: `Delete ${model.id}${model.sizeBytes ? ` (${fileSize(model.sizeBytes)})` : ''} from this computer? Agents that use it stop working until they get another model.`, confirmLabel: 'Delete', danger: true })
    if (ok && await change('Deleting', 'model.delete', { model: model.id })) say(`Deleted ${model.name}.`)
  }

  const benchmark = async (model: LocalModel) => {
    const r = await run(`Measuring ${model.name}`, 'model.benchmark', { model: model.id })
    if (r) say(`${model.name} writes ${speedText(r.tokensPerSecond)}, reads ${speedText(r.promptPerSecond)}${r.withoutSpeculative ? `; ${speedText(r.withoutSpeculative)} without speculative decoding` : ''}.`)
  }

  const modelKey = (input: string, model: LocalModel | undefined): boolean => {
    if (!model) return false
    switch (input) {
      case ' ':
        if (!isInstalled(model)) return true
        void (model.status === 'loaded' ? change('Unloading', 'model.unload', { model: model.id }) : change(`Loading ${model.name}`, 'model.load', { model: model.id }))
        return true
      case 'e': if (isInstalled(model)) { setStep({ kind: 'options', model }); setNote(null) } return true
      case 'p':
        if (model.status === 'downloading') void change('Pausing', 'model.pause', { model: model.id })
        else if (model.status === 'paused') void change('Continuing', 'model.download', { model: model.id })
        return true
      case 'b': if (isInstalled(model)) void benchmark(model); return true
      case 'd': void remove(model); return true
      default: return false
    }
  }

  const updateEngine = async () => {
    const checked = await change('Checking for a newer engine', 'engine.check')
    const update = checked?.engine.update
    if (!checked || !update) { if (checked) say(`${checked.engine.version ?? ''} is the newest.`); return }
    if (!update.tested && !await store.actions.confirm({ title: `Install ${update.version}`, message: `${update.version} is not tested with this ADF release (${fileSize(update.downloadBytes)}). When it does not start, ADF goes back to ${checked.engine.version ?? checked.engine.pinnedVersion}.`, confirmLabel: 'Install' })) return
    await change(`Installing ${update.version}`, 'engine.install', { version: update.version })
  }

  const engineKey = (input: string): boolean => {
    if (!state) return false
    const found = state.foundFolders[0]
    if (input === 'e') { setStep({ kind: 'settings' }); setNote(null) }
    else if (input === 's') void (state.engine.status === 'running' ? change('Stopping the engine', 'engine.stop') : change('Starting the engine', 'engine.start'))
    else if (input === 'i' && state.engine.status === 'not-installed') void change('Installing the engine', 'engine.install', {})
    else if (input === 'u' && state.engine.status !== 'not-installed') void updateEngine()
    else if (input === 'f' && found) void change('Adding the folder', 'settings.update', { folders: [...state.settings.folders, found.path] })
    else return false
    return true
  }

  const formOpen = step?.kind === 'options' || step?.kind === 'settings'
  useKeys((input, key) => {
    if (key.escape || (key.ctrl && input === 'c')) {
      if (step) { setStep(null); setIndex(0) }
      else if (tab === 'find' && query && key.escape) show({ query: '' })
      else close()
      return true
    }
    if (step || key.ctrl || key.meta) return false
    if (key.leftArrow || key.rightArrow) {
      const at = MODELS_TABS.findIndex(t => t.id === tab)
      show({ tab: MODELS_TABS[(at + (key.rightArrow ? 1 : MODELS_TABS.length - 1)) % MODELS_TABS.length].id })
      return true
    }
    if (tab === 'engine') return engineKey(input)
    if (tab !== 'find') return false
    if (key.backspace || key.delete) { show({ query: query.slice(0, -1) }); return true }
    if (input && !key.return && !key.tab && !/[\u0000-\u001f\u007f]/.test(input)) { show({ query: query + input }); return true }
    return false
  }, { layer: 'overlay', active: !formOpen })
  usePaste(text => { show({ query: query + text.replace(/\s+/g, ' ').trim() }) }, { isActive: tab === 'find' && !step })

  const footer = working ? <Spinner label={`${working}…`} />
    : note ? <Text color={note.failed ? theme.color.error : theme.color.success} wrap="wrap">{note.failed ? theme.glyph.cross : theme.glyph.check} {note.text}</Text>
      : null

  if (step?.kind === 'options') {
    return (
      <OptionsForm model={step.model} width={dialogWidth} height={height} back={() => setStep(null)} save={async options => {
        try {
          setState(await store.client.localModels('model.options', { model: step.model.id, options }))
          setStep(null)
          say(step.model.status === 'loaded' ? 'Saved. The model reloads on its next request.' : 'Saved.')
          return null
        } catch (err) { return modelsProblem(err) }
      }} />
    )
  }
  if (step?.kind === 'settings' && state) {
    return (
      <SettingsForm state={state} width={dialogWidth} height={height} back={() => setStep(null)} save={async ({ settings, token }: SettingsChange) => {
        try {
          if (Object.keys(settings).length) setState(await store.client.localModels('settings.update', settings))
          if (token) setState(await store.client.localModels('token.set', { token }))
          setStep(null)
          say('Saved.')
          return null
        } catch (err) { return modelsProblem(err) }
      }} />
    )
  }

  const fitColor = (verdict: FitVerdict | undefined): string | undefined =>
    verdict === 'fits' ? theme.color.success : verdict === 'slow' ? theme.color.warn : verdict === 'too-large' ? theme.color.error : theme.color.dim
  const pointer = (selected: boolean) => <Text color={selected ? theme.color.accent : theme.color.dim}>{selected ? theme.glyph.pointer : ' '} </Text>

  if (step?.kind === 'repo') {
    const { detail, entry } = step
    const about = detail ? [features(detail.facts, detail.vision), detail.licence, detail.gated ? 'accept the licence on its page first' : ''].filter(Boolean).join(` ${theme.glyph.sep} `) : ''
    return (
      <Modal title={entry.name} width={dialogWidth} hints={[{ keys: 'up down', label: 'move' }, { keys: 'enter', label: 'download' }, { keys: 'esc', label: 'back' }]}>
        <Text color={theme.color.muted} wrap="truncate-end">{detail?.url ?? entry.repo}</Text>
        {about ? <Text color={theme.color.muted} wrap="truncate-end">{about}</Text> : null}
        {detail ? (
          <List<CatalogFile>
            items={detail.files}
            getKey={f => f.model}
            height={Math.min(listHeight, Math.max(1, detail.files.length))}
            width={inner}
            keyLayer="overlay"
            selectedIndex={index}
            onSelectedIndexChange={setIndex}
            onSubmit={f => { if (f.installed) setNote({ text: `${f.model} is already here.`, failed: false }); else void download(f.model) }}
            emptyText="No GGUF files. ADF runs GGUF models only."
            renderItem={(f, { selected }) => (
              <Text wrap="truncate-end" inverse={theme.mono && selected}>
                {pointer(selected)}
                <Text bold={selected} color={theme.color.text}>{fit(f.quant, 16)}</Text>
                <Text color={theme.color.muted}>{fit(fileSize(f.sizeBytes), 9, 'right')}  </Text>
                <Text color={fitColor(f.fit.verdict)}>{fit(FIT_TEXT[f.fit.verdict], 10)}</Text>
                <Text color={theme.color.dim}>{fit(f.fit.bytes ? `${memorySize(f.fit.bytes)} memory` : '', 16)}</Text>
                <Text color={theme.color.accent}>{f.installed ? 'installed' : f.recommended ? 'recommended' : ''}</Text>
              </Text>
            )}
          />
        ) : <Spinner label="reading the files…" />}
        {footer}
      </Modal>
    )
  }

  const models = state?.models ?? []
  const current = models[Math.min(index, models.length - 1)]
  const hints: KeyHintSpec[] = tab === 'installed'
    ? [...(agent ? [{ keys: 'enter', label: `use for ${truncate(agent.handle || agent.name || '', 16)}` }] : []), { keys: 'space', label: current?.status === 'loaded' ? 'unload' : 'load' }, { keys: 'e', label: 'options' }, { keys: 'p', label: 'pause / continue' }, { keys: 'b', label: 'benchmark' }, { keys: 'd', label: 'delete' }]
    : tab === 'find' ? [{ keys: 'a-z', label: 'search' }, { keys: 'enter', label: 'files' }]
      : [
          { keys: 'e', label: 'settings' },
          ...(state?.engine.status === 'not-installed' ? [{ keys: 'i', label: 'install' }] : [{ keys: 's', label: state?.engine.status === 'running' ? 'stop' : 'start' }, { keys: 'u', label: 'update' }]),
          ...(state?.foundFolders.length ? [{ keys: 'f', label: `use ${state.foundFolders[0].app}’s models` }] : []),
        ]

  return (
    <Modal title="Local models" width={dialogWidth} wrapHints hints={[...hints, { keys: 'left right', label: 'tab' }, { keys: 'esc', label: 'close' }]}>
      <TabStrip tabs={MODELS_TABS} active={tab} width={inner} right={state ? truncate(`engine ${state.engine.status}`, 26) : ''} />
      {tab === 'installed' && !state ? (note ? null : <Spinner label="reading the models…" />) : null}
      {tab === 'installed' && state ? (
        <>
          <List
            items={models}
            getKey={m => m.id}
            height={Math.min(listHeight, Math.max(1, models.length))}
            width={inner}
            keyLayer="overlay"
            selectedIndex={index}
            onSelectedIndexChange={setIndex}
            onSubmit={use}
            onKey={(input, key, m) => !key.ctrl && !key.meta && modelKey(key.delete ? 'd' : input, m)}
            emptyText="No models yet. → Find lists recommended ones."
            renderItem={(m, { selected }) => (
              <Text wrap="truncate-end" inverse={theme.mono && selected}>
                {pointer(selected)}
                <Text bold={selected} color={theme.color.text}>{fit(m.quant && !m.name.includes(m.quant) ? `${m.name} ${m.quant}` : m.name, Math.max(16, inner - 49))}</Text>
                <Text color={m.status === 'loaded' ? theme.color.success : m.status === 'failed' ? theme.color.error : m.status === 'unloaded' ? theme.color.dim : theme.color.warn}> {fit(modelStatus(m), 16)}</Text>
                <Text color={theme.color.muted}>{fit(fileSize(m.sizeBytes), 8, 'right')} {fit(tokenCount(m.context), 6, 'right')} {fit(speedText(m.tokensPerSecond), 12, 'right')}</Text>
              </Text>
            )}
          />
          {current ? (
            <Text color={current.error ? theme.color.error : theme.color.dim} wrap="truncate-end">
              {current.error ?? (current.status === 'downloading' && transferText(current.progress) ? transferText(current.progress) : current.id)}
            </Text>
          ) : null}
          {state.engine.status === 'installing' ? <Text color={theme.color.dim}>Engine  {transferText(state.engine.progress)}</Text> : null}
          {state.engine.pending ? <Text color={theme.color.dim}>{PENDING_TEXT}</Text> : null}
          {!state.settings.enabled ? <Text color={theme.color.warn}>Local models are off: → Engine, e settings.</Text> : null}
        </>
      ) : null}
      {tab === 'find' ? (
        <>
          <Text wrap="truncate-end">
            <Text color={theme.color.muted}>search </Text>
            <Text color={theme.color.text}>{query}</Text>
            <Text color={theme.color.accent}>_</Text>
            {query ? null : <Text color={theme.color.dim}>  Hugging Face; these are recommended</Text>}
          </Text>
          {entries ? (
            <List
              items={entries}
              getKey={e => e.repo}
              height={Math.min(listHeight, Math.max(1, entries.length))}
              width={inner}
              keyLayer="overlay"
              selectedIndex={index}
              onSelectedIndexChange={setIndex}
              onSubmit={openRepo}
              emptyText={query ? `No model matches "${query}".` : 'The list is empty.'}
              renderItem={(e, { selected }) => (
                <Text wrap="truncate-end" inverse={theme.mono && selected}>
                  {pointer(selected)}
                  <Text bold={selected} color={theme.color.text}>{fit(e.tested && !query ? e.name : e.repo, Math.max(16, Math.floor(inner / 2) - 4))}</Text>
                  <Text color={theme.color.muted}> {fit(fileSize(e.sizeBytes), 8, 'right')}  </Text>
                  <Text color={fitColor(e.fit?.verdict)}>{fit(e.fit ? FIT_TEXT[e.fit.verdict] : '', 10)}</Text>
                  <Text color={theme.color.dim}>{features(e.facts, e.vision)}</Text>
                </Text>
              )}
            />
          ) : <Spinner label="searching…" />}
          {entries?.[index]?.description ? <Text color={theme.color.dim} wrap="truncate-end">{entries[index].description}</Text> : null}
        </>
      ) : null}
      {tab === 'engine' && state ? (
        <Box flexDirection="column">
          {([
            ['Engine', engineText(state.engine) + (state.engine.portTaken ? ` (port ${state.settings.port} was in use)` : '')],
            ...(state.engine.update ? [['Update', `${state.engine.update.version}${state.engine.update.tested ? '' : ', not tested with this ADF release'}`]] : []),
            ['Memory', memoryText(state)],
            ['Machine', machineText(state.hardware)],
            ['Folder', `${state.modelsDir}${state.freeDiskBytes === undefined ? '' : ` (${fileSize(state.freeDiskBytes)} free)`}`],
            ...state.settings.folders.map(f => ['More', f]),
            ...state.foundFolders.map(f => ['Found', `${f.path} (${f.app}, ${f.models} models)`]),
          ] as Array<[string, string]>).flatMap(([label, value]) => wrapText(value, inner - 10).map((line, i) => (
            <Text key={`${label}:${value}:${i}`}><Text color={theme.color.muted}>{fit(i ? '' : label, 10)}</Text><Text color={theme.color.text}>{line}</Text></Text>
          )))}
          {state.engine.pending ? <Text color={theme.color.dim}>{PENDING_TEXT}</Text> : null}
          {state.engine.error ? <Text color={theme.color.error} wrap="wrap">{state.engine.error}</Text> : null}
        </Box>
      ) : null}
      {footer}
    </Modal>
  )
}
