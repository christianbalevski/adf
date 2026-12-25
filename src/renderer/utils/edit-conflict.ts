import { useEditorTabsStore, type TabConflict } from '../stores/editor-tabs.store'
import { useAgentStore } from '../stores/agent.store'
import { describeWriter, type ResourceConflict, type ResourceWriter } from '../../shared/types/resource-revision.types'
import { agentNameOf, reportFailure } from '../stores/failure-notices.store'
import type { ModelNotInEffect } from '../../shared/utils/model-not-in-effect'
import { openApi } from './runtime-api'
import { unsavedDrafts } from '../hooks/useDraft'
import { agentIsSettled, captureAgentView, isCurrentAgentView } from './agent-view'

/**
 * W3-F: saving over the revision an editor last saw, and what the editor does
 * when someone else wrote in between. Shared by the editor tabs and the
 * config panel.
 *
 * A refused save is a conflict only when the text the edit was based on is
 * no longer what is there. When it still is, only the revision moved (a
 * restarted daemon, a write that changed nothing, this window's own earlier
 * save): the save goes again over the new revision without asking.
 */

/** What setDocument / writeInternalFile / setAgentConfig answer (preload). */
export type SaveAnswer = { success?: boolean; error?: string; revision?: number; modelNotInEffect?: ModelNotInEffect[]; conflict?: ResourceConflict } | null | undefined

/** What a save is based on: the revision and text of the file when the edit began. */
export interface SaveBase {
  revision: number | undefined
  baseContent: string
}

export type SaveOutcome =
  | { kind: 'failed'; error: string }
  | { kind: 'cancelled' }
  | { kind: 'saved'; revision?: number }
  | { kind: 'retry'; baseRevision: number }
  | { kind: 'conflict'; conflict: TabConflict }

/**
 * `baseContent`: the text the edit started from; `sent`: the text saved.
 * An answer without a conflict counts as saved (an older daemon never
 * refuses).
 */
export function classifySave(answer: SaveAnswer, baseContent: string, sent: string): SaveOutcome {
  const conflict = answer?.conflict
  if (!conflict) return answer?.success === false
    ? { kind: 'failed', error: answer.error || 'The file was not saved.' }
    : { kind: 'saved', revision: answer?.revision }
  // Someone wrote exactly this text: nothing of theirs would be lost.
  if (conflict.content === sent) return { kind: 'saved', revision: conflict.revision }
  if (conflict.content != null && conflict.content === baseContent) return { kind: 'retry', baseRevision: conflict.revision }
  return { kind: 'conflict', conflict: { content: conflict.content ?? null, revision: conflict.revision, writer: conflict.writer } }
}

/**
 * Save an editor tab's text over its revision and apply the answer to the
 * tab: saved (its new revision), saved again over a revision that only moved,
 * or a conflict (the tab keeps `content` and shows the notice).
 */
export async function saveTabContent(
  path: string,
  content: string,
  write: (content: string, baseRevision: number | undefined) => Promise<SaveAnswer>,
  base?: SaveBase,
  current: () => boolean = () => true,
): Promise<SaveOutcome> {
  const store = useEditorTabsStore.getState
  const tab = store().tabs.find((t) => t.path === path)
  // The base taken when the save was scheduled (editor-save.ts), else the tab's now.
  const baseContent = base ? base.baseContent : tab?.savedContent ?? ''
  const baseRevision = base ? base.revision : tab?.revision
  let outcome = classifySave(await write(content, baseRevision), baseContent, content)
  if (!current()) return { kind: 'cancelled' }
  if (outcome.kind === 'retry') {
    console.info(`[Editor] ${path}: revision moved without a change to the text; saving over ${outcome.baseRevision}`)
    outcome = classifySave(await write(content, outcome.baseRevision), baseContent, content)
    if (!current()) return { kind: 'cancelled' }
    // Moved twice in a row: let the user see it rather than loop.
    if (outcome.kind === 'retry') outcome = { kind: 'conflict', conflict: { content: baseContent, revision: outcome.baseRevision, writer: null } }
  }
  if (outcome.kind === 'failed') {
    // Closing a tab can race its save's answer. Failed text still needs a home.
    if (!store().tabs.some((t) => t.path === path)) {
      store().openTab(path, baseContent, false, undefined, baseRevision)
      store().updateTabContent(path, content)
    }
    return outcome
  }
  if (outcome.kind === 'cancelled') return outcome
  if (outcome.kind === 'conflict') {
    // A tab closed while this save was on its way comes back with the
    // notice: the refused text has nowhere else to go.
    if (!store().tabs.some((t) => t.path === path)) store().openTab(path, outcome.conflict.content ?? content, false, undefined, outcome.conflict.revision)
    store().setTabConflict(path, outcome.conflict, content)
    return outcome
  }
  store().markTabSaved(path, content)
  const now = store().tabs.find((t) => t.path === path)
  // Only while the tab still holds what this save wrote: a change that
  // arrived meanwhile carries its own (newer) revision.
  if (now && !now.conflict && now.savedContent === content) store().setTabRevision(path, outcome.revision)
  return outcome
}

/** The notice's sentence: "<what> was changed by <writer> while you were editing." */
export function conflictMessage(what: string, writer: ResourceWriter | null | undefined): string {
  return `${what} was changed by ${describeWriter(writer)} while you were editing.`
}

/** A config refusal: their config, the revision it is, who wrote it. */
export interface ConfigConflict {
  theirs: unknown
  revision: number
  writer: ResourceWriter | null
}

export type ConfigSaveOutcome =
  | { kind: 'saved'; revision?: number }
  /** `name`: the agent was renamed meanwhile, and nothing else changed. */
  | { kind: 'retry'; baseRevision: number; name?: string }
  | { kind: 'conflict'; conflict: ConfigConflict }

/**
 * classifySave for the config panel. `baseConfig`: the config the edit
 * started from (null: never retry). Configs compare as stable JSON without
 * `metadata.updated_at`, which every save stamps.
 */
export function classifyConfigSave(answer: SaveAnswer, baseConfig: unknown, sent: unknown): ConfigSaveOutcome {
  const conflict = answer?.conflict
  if (!conflict) return { kind: 'saved', revision: answer?.revision }
  const theirs = conflict.config
  if (theirs != null && configFingerprint(theirs) === configFingerprint(sent)) return { kind: 'saved', revision: conflict.revision }
  if (theirs != null && baseConfig != null && configFingerprint(theirs) === configFingerprint(baseConfig)) return { kind: 'retry', baseRevision: conflict.revision }
  const [their, base, mine] = [theirs, baseConfig, sent] as Array<{ name?: string } | null | undefined>
  if (their?.name && base && mine?.name === base.name && configFingerprint({ ...their, name: base.name }) === configFingerprint(base)) {
    return { kind: 'retry', baseRevision: conflict.revision, name: their.name }
  }
  return { kind: 'conflict', conflict: { theirs: theirs ?? null, revision: conflict.revision, writer: conflict.writer } }
}

function configFingerprint(config: unknown): string {
  if (!config || typeof config !== 'object') return stableJson(config)
  const c = config as { metadata?: Record<string, unknown> }
  return stableJson(c.metadata ? { ...c, metadata: { ...c.metadata, updated_at: undefined } } : c)
}

/** Stable JSON (sorted keys), to compare two configs regardless of key order. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v
    return Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map((k) => [k, (v as Record<string, unknown>)[k]]))
  })
}

/**
 * Close or agent switch over unsaved text (under a "changed elsewhere"
 * notice, or in a panel's fields and not savable): ask before it goes. `paths`: the tabs being closed; without it,
 * every conflicted tab and the config panel's version (an agent switch).
 * True: go ahead (the user discarded, or nothing was at stake). The
 * recovery copies go with the conflicts (edit-recovery.ts).
 */
export function confirmDiscardConflicts(
  paths?: readonly string[],
  confirm: (message: string) => boolean = (message) => window.confirm(message),
): boolean {
  const names = useEditorTabsStore.getState().tabs.filter((t) => t.conflict && (!paths || paths.includes(t.path))).map((t) => t.path)
  if (!paths && useAgentStore.getState().configConflict) names.push('the config')
  const listOf = (items: string[]) => items.length === 1 ? items[0] : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
  const themOf = (items: string[]) => items.length === 1 ? 'it' : 'them'
  const drafts = paths ? null : unsavedDrafts()
  const all = [...names, ...drafts?.names ?? []]
  if (all.length === 0) return true
  const changed = names.length === 0 ? '' : `Someone else changed ${names.length === all.length ? themOf(names) : listOf(names)} while you were editing. `
  const ok = confirm(`Discard your unsaved changes to ${listOf(all)}?\n\n${changed}OK discards your version. Cancel keeps ${themOf(all)} open.`)
  if (ok) drafts?.discard()
  return ok
}

/**
 * A one-shot config change from outside the config panel (Identity → publish
 * attestations, the provider setup dialog): read the config with its
 * revision, apply `change`, save over that revision. Refused because
 * someone else saved in between: read again and apply the change to their
 * config (the change is a few fields, not a stale copy of the whole), up to
 * three times. The store takes the saved config and its revision, so the
 * config panel's next save is based on it and does not blame another window
 * for this one's change. Answers the saved config, or null.
 */
export async function changeAgentConfig<C extends object>(change: (config: C) => C): Promise<C | null> {
  const api = openApi()
  if (!api?.getAgentConfigWithRevision) return null
  // Neither call names the agent: the one that is open now stays the one that is changed.
  const view = captureAgentView()
  for (let attempt = 0; attempt < 3; attempt++) {
    const read = await api.getAgentConfigWithRevision()
    if (!read?.config) return null
    if (!agentIsSettled('Settings', view)) return null
    const updated = change(read.config as unknown as C)
    const saved = await api.setAgentConfig(updated, read.revision !== undefined ? { baseRevision: read.revision } : undefined)
    if (saved?.conflict) {
      console.info(`[Config] Changed elsewhere since it was read (by ${describeWriter(saved.conflict.writer)}, revision ${saved.conflict.revision}); applying the change again over it (attempt ${attempt + 2} of 3)`)
      continue
    }
    if (saved && saved.success === false) return null
    const known = useAgentStore.getState().modelNotInEffect?.map((state) => state.text) ?? []
    for (const { text } of saved?.modelNotInEffect ?? []) if (!known.includes(text)) reportFailure(agentNameOf(view.filePath ?? 'Settings'), text)
    if (!isCurrentAgentView(view)) return updated
    const store = useAgentStore.getState()
    store.setConfig(updated as never)
    store.applyConfigAnswer(saved)
    return updated
  }
  return null
}
