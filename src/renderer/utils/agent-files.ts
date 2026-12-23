import type { AgentExecutionEvent } from '../../shared/types/ipc.types'
import { toEpochMs } from './relative-time'

export type FilesSort = 'name' | 'recent'

const FILES_SORT_KEY = 'adf-files-sort'

export function loadFilesSort(): FilesSort {
  try {
    return localStorage.getItem(FILES_SORT_KEY) === 'recent' ? 'recent' : 'name'
  } catch {
    return 'name'
  }
}

export function saveFilesSort(sort: FilesSort): void {
  try {
    localStorage.setItem(FILES_SORT_KEY, sort)
  } catch { /* storage full/unavailable — non-fatal, the sort just won't stick */ }
}

/** Newest change first; ties (and unreadable times) by path. */
export function sortByRecent<T extends { path: string; updated_at: string }>(files: readonly T[]): T[] {
  const time = (f: T): number => {
    const t = toEpochMs(f.updated_at)
    return Number.isFinite(t) ? t : -Infinity
  }
  return [...files].sort((a, b) => time(b) - time(a) || a.path.localeCompare(b.path))
}

/** A text write the runtime announced (`file_updated`): the file list may have changed. */
export function isFileUpdatedEvent(event: AgentExecutionEvent | null | undefined): boolean {
  if (event?.type !== 'file_updated') return false
  const path = (event.payload as { path?: unknown } | undefined)?.path
  return typeof path === 'string' && path.length > 0
}

/**
 * One refetch per burst of change signals: the first signal schedules it,
 * later ones ride along until it runs, so a steady stream (an agent writing
 * in a loop) still refreshes every `delayMs` instead of waiting for a pause.
 * `file_updated` covers text writes only; the workspace `files` scope covers
 * every write, delete and rename, so both feed one batch.
 */
export function createBatchedRefresh(refresh: () => void, delayMs: number): { trigger: () => void; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null
  return {
    trigger: () => {
      timer ??= setTimeout(() => {
        timer = null
        refresh()
      }, delayMs)
    },
    cancel: () => {
      if (timer) clearTimeout(timer)
      timer = null
    }
  }
}

export interface FileTreeNode<F extends { path: string }> {
  name: string
  path: string
  isDir: boolean
  children: FileTreeNode<F>[]
  /** Files under a folder, at any depth; 1 for a file. */
  fileCount: number
  file?: F
}

/** Folders first, then files, each by name; every folder knows how many files it holds. */
export function buildFileTree<F extends { path: string }>(files: readonly F[]): FileTreeNode<F>[] {
  const build = (entries: readonly F[], prefix: string): FileTreeNode<F>[] => {
    const local: FileTreeNode<F>[] = []
    const dirs = new Map<string, F[]>()
    for (const file of entries) {
      const rest = prefix ? file.path.slice(prefix.length + 1) : file.path
      const slash = rest.indexOf('/')
      if (slash === -1) {
        local.push({ name: rest, path: file.path, isDir: false, children: [], fileCount: 1, file })
      } else {
        const dir = rest.slice(0, slash)
        if (!dirs.has(dir)) dirs.set(dir, [])
        dirs.get(dir)!.push(file)
      }
    }
    const dirNodes = Array.from(dirs.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, children]) => {
        const path = prefix ? `${prefix}/${name}` : name
        return { name, path, isDir: true, children: build(children, path), fileCount: children.length }
      })
    local.sort((a, b) => a.name.localeCompare(b.name))
    return [...dirNodes, ...local]
  }
  return build(files, '')
}

/** The tree as the rows on screen: a folder's children follow it while it is open. */
export function flattenFileTree<F extends { path: string }>(
  nodes: readonly FileTreeNode<F>[],
  isOpen: (dirPath: string) => boolean,
  depth = 0,
  out: Array<{ node: FileTreeNode<F>; depth: number }> = []
): Array<{ node: FileTreeNode<F>; depth: number }> {
  for (const node of nodes) {
    out.push({ node, depth })
    if (node.isDir && isOpen(node.path)) flattenFileTree(node.children, isOpen, depth + 1, out)
  }
  return out
}
