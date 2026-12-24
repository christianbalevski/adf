import { create } from 'zustand'
import type { ResourceWriter } from '../../shared/types/resource-revision.types'
import type { RuntimeId } from '../../shared/runtime-tag'
import { agentKey } from '../../shared/types/agent-ref'
import { isAgentWindow, windowRuntime } from '../utils/window-kind'
import type { SelectionComment } from '../utils/selection-comment'

interface DocumentState {
  /**
   * The opened document: distinguishes successive opens, including A → B → A,
   * reopening A, and two copies with the same agent id. A rename or a move
   * keeps it, so it is the key of the panels and the owner of unsaved text.
   */
  viewGeneration: number
  documentContent: string
  /**
   * W3-F: the revision `documentContent` is and who wrote it, when the backend
   * said (the batch, a document read, document_updated). The README tab saves
   * over it and names the writer when a change overtakes unsaved text.
   */
  documentRevision?: number
  documentWriter?: ResourceWriter | null
  isDirty: boolean
  filePath: string | null
  /**
   * The runtime of the open agent (docs/design/multi-runtime.md §5.3): its
   * calls go to `apiFor(runtimeId)`. An agent window's is its own runtime;
   * the main window's moves with the agent it opens.
   */
  runtimeId: RuntimeId
  fileName: string | null
  draftInputs: Record<string, string>
  /** Comments on file selections waiting in an agent's composer, by agent key: part of its draft. */
  draftComments: Record<string, SelectionComment[]>

  /** `meta` (W3-F): the revision and writer that came with this content; without it they stay. */
  setDocumentContent: (content: string, meta?: { revision?: number; writer?: ResourceWriter | null }) => void
  /** Opens another document. `runtimeId`: the runtime of the agent at `path`; omitted, the open agent's runtime stays. */
  setFilePath: (path: string | null, runtimeId?: RuntimeId) => void
  /** A file was renamed or moved: its drafts follow it, and the open document keeps its identity (agentFileMoved). */
  moveAgentFile: (oldPath: string, newPath: string, runtimeId: RuntimeId) => void
  setDirty: (dirty: boolean) => void
  setDraftInput: (filePath: string, value: string) => void
  removeDraftInput: (filePath: string) => void
  /** An agent's waiting comments; an empty list removes the entry. */
  setDraftComments: (key: string, comments: SelectionComment[]) => void
  reset: () => void
}

const fileNameOf = (path: string | null): string | null => path ? path.split('/').pop()?.replace('.adf', '') ?? null : null

/** `map` with the entries of the agent at `from`, its loops' included, under `to`. */
function rekeyed<T>(map: Record<string, T>, from: string, to: string): Record<string, T> {
  const moved = Object.keys(map).filter((key) => key === from || key.startsWith(`${from}#loop:`))
  if (moved.length === 0) return map
  const next = { ...map }
  for (const key of moved) {
    next[to + key.slice(from.length)] = map[key]
    delete next[key]
  }
  return next
}

export const useDocumentStore = create<DocumentState>((set) => ({
  viewGeneration: 0,
  documentContent: '',
  isDirty: false,
  filePath: null,
  runtimeId: windowRuntime,
  fileName: null,
  draftInputs: {},
  draftComments: {},

  setDocumentContent: (content, meta) =>
    set(meta ? { documentContent: content, isDirty: true, documentRevision: meta.revision, documentWriter: meta.writer ?? null } : { documentContent: content, isDirty: true }),
  setFilePath: (path, runtimeId) =>
    set((s) => ({
      viewGeneration: s.viewGeneration + 1,
      filePath: path,
      ...(runtimeId ? { runtimeId } : {}),
      fileName: fileNameOf(path)
    })),
  moveAgentFile: (oldPath, newPath, runtimeId) =>
    set((s) => {
      const key = (filePath: string) => (isAgentWindow ? filePath : agentKey({ runtimeId, filePath }))
      return {
        ...(s.filePath === oldPath && s.runtimeId === runtimeId ? { filePath: newPath, fileName: fileNameOf(newPath) } : {}),
        draftInputs: rekeyed(s.draftInputs, key(oldPath), key(newPath)),
        draftComments: rekeyed(s.draftComments, key(oldPath), key(newPath)),
      }
    }),
  setDirty: (dirty) => set({ isDirty: dirty }),
  setDraftInput: (filePath, value) =>
    set((s) => ({ draftInputs: { ...s.draftInputs, [filePath]: value } })),
  removeDraftInput: (filePath) =>
    set((s) => {
      if (!(filePath in s.draftInputs)) return s
      const next = { ...s.draftInputs }
      delete next[filePath]
      return { draftInputs: next }
    }),
  setDraftComments: (key, comments) =>
    set((s) => {
      const next = { ...s.draftComments }
      if (comments.length > 0) next[key] = comments
      else delete next[key]
      return { draftComments: next }
    }),
  reset: () =>
    set((s) => ({
      viewGeneration: s.viewGeneration + 1,
      documentContent: '',
      documentRevision: undefined,
      documentWriter: undefined,
      isDirty: false,
      filePath: null,
      runtimeId: windowRuntime,
      fileName: null,
      draftInputs: {},
      draftComments: {}
    }))
}))
