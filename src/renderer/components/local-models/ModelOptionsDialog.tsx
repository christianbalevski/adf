import { useState } from 'react'
import { ADVANCED_OPTIONS, COMMON_OPTIONS, optionDocsUrl } from '../../../shared/local-models/advanced-options'
import { memoryForModels } from '../../../shared/local-models/memory'
import { automaticSpeculative } from '../../../shared/local-models/speculative'
import type { KvCacheType, LocalModel, LocalModelOptions } from '../../../shared/types/local-models.types'
import { Dialog } from '../common/Dialog'
import { DocsLink, InfoHint } from '../common/DocsLink'
import { Button, IconButton, Select, TextInput } from '../ui'
import { CommitInput, checkWholeNumber } from '../settings/settings-inputs'
import { runLocalModels } from './local-models-state'
import { AUTOMATIC_KV_CACHE, DRAFT_NAMES, FIT_LABELS, KV_CACHE_NAMES, cleanOptions, contextSteps, draftHeads, formatContext, formatMemory, idleText, optionsFit } from './local-models-view'
import { Failure, FitLabel, type LocalModelsPageContext } from './parts'

const AUTOMATIC = 'automatic'
/** Below this, an agent's instructions and tools take a large part of the context. */
const ROOMY_CONTEXT = 32_768
const onOff = (value: boolean | undefined) => (value === undefined ? AUTOMATIC : value ? 'on' : 'off')
const fromOnOff = (value: string) => (value === AUTOMATIC ? undefined : value === 'on')

/**
 * The options of one model. Each is saved as it changes, like the rest of
 * Settings; left alone it is automatic, and the first choice says what that
 * means now. The memory line follows every change.
 */
export function ModelOptionsDialog({ page, model, onClose }: { page: LocalModelsPageContext; model: LocalModel; onClose: () => void }) {
  const { api, view, state } = page
  // What the user chose here: shown at once, and put back when the server refuses it.
  const [chosen, setChosen] = useState<LocalModelOptions | null>(null)
  const options = chosen ?? model.options
  const fit = optionsFit(model, options, state)
  const automatic = optionsFit(model, { ...options, context: undefined }, state)
  const layers = model.facts?.blockCount
  const heads = draftHeads(model)
  const idle = state.settings.idleMinutes

  const save = async (change: LocalModelOptions): Promise<boolean> => {
    const next = cleanOptions({ ...options, ...change })
    setChosen(next)
    const outcome = await runLocalModels(api, model.id, 'model.options', { model: model.id, options: next })
    setChosen((now) => (now === next ? null : now))
    return outcome.ok
  }
  const reset = () => {
    setChosen({})
    void runLocalModels(api, model.id, 'model.options', { model: model.id, options: {} }).then(() => setChosen(null))
  }

  const tokens = options.context ?? automatic?.context ?? model.context

  const contextLabel = (tokens: number) => {
    const at = optionsFit(model, { ...options, context: tokens }, state)
    return at && at.bytes > 0 ? `${formatContext(tokens)}, ${formatMemory(at.bytes)}${at.verdict === 'fits' ? '' : `, ${FIT_LABELS[at.verdict].toLowerCase()}`}` : formatContext(tokens)
  }

  return (
    <Dialog open onClose={onClose} title={model.name} wide>
      <div className="space-y-4">
        <Memory fit={fit} page={page} />
        <Failure page={page} target={model.id} />
        <div className="divide-y divide-[var(--adf-ui-separator)] border-y border-[var(--adf-ui-separator)]">
          <Row label="Context" note={tokens !== undefined && tokens < ROOMY_CONTEXT ? 'Agents use about 12,000 tokens for instructions and tools before a conversation starts.' : undefined} tip="Tokens one request can use: the conversation, the tools and the answer. More context uses more memory.">
            <Select aria-label="Context" value={options.context ?? AUTOMATIC} onChange={(e) => void save({ context: e.target.value === AUTOMATIC ? undefined : Number(e.target.value) })}>
              <option value={AUTOMATIC}>Automatic{automatic ? ` (${contextLabel(automatic.context)})` : ''}</option>
              {contextSteps(model.facts?.contextLength, options.context).map((step) => <option key={step} value={step}>{contextLabel(step)}</option>)}
            </Select>
          </Row>
          <Row label="KV cache" tip="Precision of the context in memory. Q8 uses about half the memory of F16. Q4 uses about a quarter, and answers can get worse.">
            <Select aria-label="KV cache" value={options.kvCache ?? AUTOMATIC} onChange={(e) => void save({ kvCache: e.target.value === AUTOMATIC ? undefined : e.target.value as KvCacheType })}>
              <option value={AUTOMATIC}>Automatic ({KV_CACHE_NAMES[AUTOMATIC_KV_CACHE]})</option>
              {(Object.keys(KV_CACHE_NAMES) as KvCacheType[]).map((type) => <option key={type} value={type}>{KV_CACHE_NAMES[type]}</option>)}
            </Select>
          </Row>
          {(heads.file || model.facts) && (
            <Row label="Speculative decoding" tip={speculativeTip(model)}>
              {heads.file || heads.builtIn
                ? <OnOff label="Speculative decoding" automatic={automaticSpeculative(options.advanced, heads) ? 'on' : 'off'} value={options.speculative} onChange={(speculative) => void save({ speculative })} />
                : <Select aria-label="Speculative decoding" disabled value="none"><option value="none">No draft head</option></Select>}
            </Row>
          )}
          <Row label="GPU layers" tip="Layers of the model on the GPU; the rest run on the CPU. Automatic puts as many there as free memory allows.">
            <GpuLayers layers={layers} value={options.gpuLayers} cpu={state.hardware.backend === 'cpu'} onChange={(gpuLayers) => void save({ gpuLayers })} />
          </Row>
          {model.vision && (
            <Row label="Vision" tip="Loads the part of the model that reads images. Off saves memory.">
              <OnOff label="Vision" automatic="on" value={options.vision} onChange={(vision) => void save({ vision })} />
            </Row>
          )}
          <Row label="Keep loaded" tip="The model stays in memory whatever the idle time. When the memory limit needs room, it leaves after the others.">
            <Select aria-label="Keep loaded" value={options.keepLoaded ? 'on' : AUTOMATIC} onChange={(e) => void save({ keepLoaded: e.target.value === 'on' ? true : undefined })}>
              <option value={AUTOMATIC}>Automatic ({idle === 0 ? 'always' : `unloads after ${idleText(idle)}`})</option>
              <option value="on">On</option>
            </Select>
          </Row>
        </div>
        <Advanced rows={options.advanced ?? []} docs={optionDocsUrl(state.engine.version ?? state.engine.pinnedVersion)} onSave={(advanced) => save({ advanced })} />
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--adf-ui-separator)] pt-3">
          <Button variant="ghost" size="compact" disabled={Object.keys(options).length === 0} onClick={reset}>Reset</Button>
          {model.status === 'loaded' && <span className="flex-1 text-right text-[12px] text-[var(--adf-ui-text-subtle)] max-sm:order-first max-sm:basis-full max-sm:text-left">A change reloads the model on its next request.</span>}
          <Button variant="primary" onClick={onClose}>Done</Button>
        </div>
        <span className="sr-only" role="status">{view.busy[model.id] === 'model.options' ? 'Saving' : ''}</span>
      </div>
    </Dialog>
  )
}

function speculativeTip(model: LocalModel): string {
  const heads = draftHeads(model)
  const does = (head: string) => `A small ${head} head drafts tokens and the model checks them: often faster. Benchmark shows the difference.`
  if (heads.file) return does(DRAFT_NAMES[model.draft as keyof typeof DRAFT_NAMES])
  if (heads.builtIn) return `${does('MTP')} This one is inside the model's file. Automatic leaves it off, because the engine can stop or hang with some models.`
  return 'Needs a model with a draft head, in its own file or inside the model.'
}

function Row({ label, tip, note, children }: { label: string; tip: string; note?: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1.5 py-2.5">
      <div className="min-w-[9rem] text-[13px] font-medium text-[var(--adf-ui-text)]">{label}<InfoHint tip={tip} /></div>
      <div className="w-full sm:w-72">{children}</div>
      {note && <p role="status" className="w-full text-[12px] leading-5 text-[var(--adf-ui-warning)]">{note}</p>}
    </div>
  )
}

function OnOff({ label, automatic, value, onChange }: { label: string; automatic: 'on' | 'off'; value: boolean | undefined; onChange: (value: boolean | undefined) => void }) {
  return (
    <Select aria-label={label} value={onOff(value)} onChange={(e) => onChange(fromOnOff(e.target.value))}>
      <option value={AUTOMATIC}>Automatic ({automatic})</option>
      <option value="on">On</option>
      <option value="off">Off</option>
    </Select>
  )
}

/** Automatic, all, none, or a number of layers. */
function GpuLayers({ layers, value, cpu, onChange }: { layers: number | undefined; value: number | undefined; cpu: boolean; onChange: (value: number | undefined) => void }) {
  const most = layers !== undefined ? layers + 1 : 999
  const [typing, setTyping] = useState(value !== undefined && value !== 0 && value < most)
  const shown = typing ? 'number' : value === undefined ? AUTOMATIC : value === 0 ? 'none' : value >= most ? 'all' : 'number'
  return (
    <div className="flex items-start gap-1.5">
      <Select
        aria-label="GPU layers"
        value={shown}
        onChange={(e) => {
          const next = e.target.value
          setTyping(next === 'number')
          if (next === AUTOMATIC) onChange(undefined)
          if (next === 'all') onChange(most)
          if (next === 'none') onChange(0)
        }}
      >
        <option value={AUTOMATIC}>Automatic ({cpu ? 'none, CPU' : 'as many as fit'})</option>
        <option value="all">All{layers !== undefined ? ` (${most})` : ''}</option>
        <option value="none">None</option>
        <option value="number">Number</option>
      </Select>
      {shown === 'number' && (
        <CommitInput
          aria-label="Number of GPU layers"
          inputMode="numeric"
          value={value === undefined ? '' : String(value)}
          onCommit={(raw) => onChange(Number(raw))}
          check={(raw) => { const r = checkWholeNumber(raw, 0, most); return r.ok ? null : r.error }}
          className="!w-20"
        />
      )}
    </div>
  )
}

function Memory({ fit, page }: { fit: ReturnType<typeof optionsFit>; page: LocalModelsPageContext }) {
  const { hardware } = page.state
  if (!fit || fit.bytes <= 0) return <p className="text-[12px] text-[var(--adf-ui-text-muted)]">Memory: not known for this file.</p>
  const most = memoryForModels(hardware)
  const share = Math.min(1, fit.bytes / most)
  const tone = fit.verdict === 'fits' ? 'bg-[var(--adf-ui-success)]' : fit.verdict === 'slow' ? 'bg-[var(--adf-ui-warning)]' : 'bg-[var(--adf-ui-danger)]'
  return (
    <div className="space-y-1.5" aria-live="polite" data-memory={fit.bytes}>
      <div className="flex items-baseline justify-between gap-3 text-[12px]">
        <span className="text-[var(--adf-ui-text-muted)]">
          <strong className="text-[13px] font-semibold tabular-nums text-[var(--adf-ui-text)]">{formatMemory(fit.bytes)}</strong> of {formatMemory(most)}, estimated
        </span>
        <FitLabel fit={fit} hardware={hardware} />
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-[var(--adf-ui-separator)]">
        <div className={`h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none ${tone}`} style={{ width: `${share * 100}%` }} />
      </div>
    </div>
  )
}

type AdvancedRow = { key: string; value: string }
/** What is typed and not saved yet: the common options by name, and the rows below them. */
interface AdvancedDraft { common: Record<string, string>; others: AdvancedRow[] }

const isCommon = (key: string) => COMMON_OPTIONS.some((option) => option.key === key)

/** Any other llama-server option: the common ones as fields, empty for the engine's default, and rows for the rest. Saved when a field is left; what the server refuses stays in the fields. */
function Advanced({ rows, docs, onSave }: { rows: AdvancedRow[]; docs: string; onSave: (rows: AdvancedRow[]) => Promise<boolean> }) {
  const [draft, setDraft] = useState<AdvancedDraft | null>(null)
  // As it was when the dialog opened: emptying the last field does not close it.
  const [open] = useState(rows.length > 0)
  const saved: AdvancedDraft = {
    common: Object.fromEntries(rows.filter((r) => isCommon(r.key)).map((r) => [r.key, r.value])),
    others: rows.filter((r) => !isCommon(r.key)),
  }
  const { common, others } = draft ?? saved
  const store = async (from: AdvancedDraft) => {
    const named = from.others.map((r) => ({ key: r.key.trim().replace(/^-+/, ''), value: r.value.trim() })).filter((r) => r.key)
    const set = COMMON_OPTIONS.map(({ key }) => ({ key, value: (from.common[key] ?? '').trim() })).filter((r) => r.value)
    const inOrder = (list: AdvancedRow[]) => JSON.stringify([...list].sort((a, b) => a.key.localeCompare(b.key)))
    const next = [...set, ...named]
    const done = inOrder(next) === inOrder(rows) || await onSave(next)
    // A row without a name yet stays on screen too.
    if (done && named.length === from.others.length) setDraft((now) => (now === from ? null : now))
  }
  const commit = () => { if (draft) void store(draft) }
  const onKeyDown = (e: React.KeyboardEvent) => { if (e.key === 'Enter') commit() }
  const edit = (index: number, change: Partial<AdvancedRow>) => setDraft({ common, others: others.map((r, i) => (i === index ? { ...r, ...change } : r)) })
  return (
    <details className="group" open={open}>
      <summary className="cursor-pointer select-none text-[13px] font-medium text-[var(--adf-ui-text)]">Advanced</summary>
      <div className="mt-2 space-y-2">
        <div className="flex items-baseline justify-between gap-3 text-[12px] leading-5 text-[var(--adf-ui-text-muted)]">
          <span>llama-server options by their long name.</span>
          <DocsLink href={docs} label="Documentation" className="!text-[12px]" />
        </div>
        <div className="grid gap-x-6 gap-y-1.5 sm:grid-cols-2">
          {COMMON_OPTIONS.map(({ key, tip }) => (
            <div key={key} className="flex items-center justify-between gap-2">
              <span className="whitespace-nowrap font-mono text-[12px] text-[var(--adf-ui-text)]">{key}<InfoHint tip={tip} /></span>
              <TextInput aria-label={key} placeholder="Default" value={common[key] ?? ''} onChange={(e) => setDraft({ common: { ...common, [key]: e.target.value }, others })} onBlur={commit} onKeyDown={onKeyDown} className="!w-28 font-mono !text-[12px]" />
            </div>
          ))}
        </div>
        {others.map((row, i) => (
          <div key={i} className="flex items-center gap-1.5">
            <TextInput aria-label={`Option ${i + 1}`} placeholder="Option" list="adf-llama-options" value={row.key} onChange={(e) => edit(i, { key: e.target.value })} onBlur={commit} onKeyDown={onKeyDown} className="font-mono !text-[12px]" />
            <TextInput aria-label={`Value ${i + 1}`} placeholder="Value" value={row.value} onChange={(e) => edit(i, { value: e.target.value })} onBlur={commit} onKeyDown={onKeyDown} className="font-mono !text-[12px]" />
            <IconButton aria-label={`Remove option ${i + 1}`} size="default" onClick={() => { const next = { common, others: others.filter((_, at) => at !== i) }; setDraft(next); void store(next) }}>&times;</IconButton>
          </div>
        ))}
        <datalist id="adf-llama-options">{Object.keys(ADVANCED_OPTIONS).filter((name) => !isCommon(name)).map((name) => <option key={name} value={name} />)}</datalist>
        <Button size="compact" onClick={() => setDraft({ common, others: [...others, { key: '', value: '' }] })}>Add</Button>
      </div>
    </details>
  )
}
