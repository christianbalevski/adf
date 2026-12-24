import { useState, useEffect, useCallback, useMemo, useRef, memo } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useDocumentStore } from '../../stores/document.store'
import { quoted, useDraft, writeDraft } from '../../hooks/useDraft'
import { agentIsSettled, captureAgentView } from '../../utils/agent-view'
import { useEditorTabsStore } from '../../stores/editor-tabs.store'
import { Dialog } from '../common/Dialog'
import { DocsLink } from '../common/DocsLink'
import { DOCS } from '../../../shared/constants/docs-links'
import { CORE_FILES, deleteAgentFile, downloadAgentFile, renameAgentFile, renameAgentFolder } from '../../utils/agent-file-actions'
import { MAX_INLINE_BINARY_BYTES, resolveImageMime } from '../../../shared/utils/image-files'
import { useWorkspaceImage } from '../editor/ImageViewer'
import type { AgentExecutionEvent } from '../../../shared/types/ipc.types'
import { useDockPanelState } from '../../stores/dock-panel-state'
import { absoluteTime, relativeTime, toEpochMs } from '../../utils/relative-time'
import { buildFileTree, createBatchedRefresh, flattenFileTree, isFileUpdatedEvent, loadFilesSort, saveFilesSort, sortByRecent, type FileTreeNode, type FilesSort } from '../../utils/agent-files'
import { useNow } from '../../hooks/useNow'
import { openApi, useOpenRuntime } from '../../utils/runtime-api'

type FileProtectionLevel = 'read_only' | 'no_delete' | 'none'

interface FileEntry {
  path: string
  size: number
  mime_type?: string
  protection: FileProtectionLevel
  authorized: boolean
  created_at: string
  updated_at: string
}

interface LocalTable {
  name: string
  row_count: number
}

/** Files every agent is seeded with. While these are all it has, the panel
 *  shows a getting-started hint with the docs link. */
const SEEDED_FILES = new Set(['README.md', 'mind.md', 'soul.md'])

type FileNode = FileTreeNode<FileEntry>

/** Refetches after change signals run at most this often. */
const REFRESH_MS = 300
/** A list row's height before it is measured (py-1 text-xs plus the gap). */
const ROW_HEIGHT = 26

/** The previous value while the refetched one has the same content, so an unchanged list re-renders nothing. */
function keepIfSame<T>(prev: T, next: T): T {
  return JSON.stringify(prev) === JSON.stringify(next) ? prev : next
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * The file detail dialog's preview for an image: the same read, allowlist and
 * size cap as the editor's image tab, scaled down to fit the dialog. "Open in
 * editor" is where the full-size view lives.
 */
function ImagePreview({ path, mime, size }: { path: string; mime: string; size: number }) {
  const image = useWorkspaceImage(path, mime)
  const [decodeFailed, setDecodeFailed] = useState(false)
  if (image.status === 'ready' && !decodeFailed) {
    return (
      <div className="flex justify-center overflow-hidden rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-900 p-3">
        <img
          src={image.url}
          alt={path}
          draggable={false}
          onError={() => setDecodeFailed(true)}
          className="image-checkerboard max-h-[40vh] max-w-full object-contain"
        />
      </div>
    )
  }
  return (
    <p className="text-sm text-neutral-500 dark:text-neutral-400">
      {image.status === 'loading' && 'Loading image'}
      {image.status === 'missing' && 'File not found.'}
      {image.status === 'too-large' &&
        `This image is ${formatSize(size)}. Images larger than ${formatSize(MAX_INLINE_BINARY_BYTES)} are not displayed.`}
      {(image.status === 'failed' || decodeFailed) && `This file could not be displayed as an image (${formatSize(size)}).`}
    </p>
  )
}

function formatDate(iso: string): string {
  const d = new Date(iso)
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
}

/** Reads the clock itself: a minute passing re-renders the visible time cells, not the list. */
function FileTime({ updatedAt }: { updatedAt: string }) {
  const now = useNow(60_000)
  const at = toEpochMs(updatedAt)
  return (
    <span className="text-[10px] text-[var(--adf-ui-text-subtle)] shrink-0 tabular-nums" title={`Modified ${absoluteTime(at)}`}>
      {relativeTime(at, now)}
    </span>
  )
}

const FileRow = memo(function FileRow({ file, name, depth, onClick, onDoubleClick }: {
  file: FileEntry
  name: string
  depth: number
  onClick: (file: FileEntry) => void
  onDoubleClick: (path: string) => void
}) {
  return (
    <div
      className="flex items-center gap-2 px-2 py-1 rounded hover:bg-neutral-50 dark:hover:bg-neutral-800 cursor-pointer"
      style={{ paddingLeft: `${8 + depth * 16}px` }}
      onClick={() => onClick(file)}
      onDoubleClick={(e) => {
        e.stopPropagation()
        onDoubleClick(file.path)
      }}
      title={`Click to preview, double-click to open in editor: ${file.path}`}
    >
      <span className="text-xs truncate flex-1 min-w-0 text-neutral-700 dark:text-neutral-300">
        {name}
      </span>
      <span className="text-[10px] text-[var(--adf-ui-text-subtle)] shrink-0">
        {formatSize(file.size)}
      </span>
      <FileTime updatedAt={file.updated_at} />
      {file.authorized && (
        <span className="shrink-0 px-1.5 py-0.5 text-[10px] rounded bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400">
          authorized
        </span>
      )}
      {file.protection !== 'none' && (
        <span
          className={`shrink-0 px-1.5 py-0.5 text-[10px] rounded ${
            file.protection === 'read_only'
              ? 'bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400'
              : 'bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400'
          }`}
        >
          {file.protection === 'read_only' ? 'read-only' : 'no-delete'}
        </span>
      )}
    </div>
  )
})

const FolderRow = memo(function FolderRow({ node, depth, collapsed, onToggle, onNameClick, onNameDoubleClick }: {
  node: FileNode
  depth: number
  collapsed: boolean
  onToggle: (path: string) => void
  onNameClick: (path: string, clicks: number) => void
  onNameDoubleClick: (path: string) => void
}) {
  return (
    <button
      type="button"
      onClick={() => onToggle(node.path)}
      aria-expanded={!collapsed}
      className="flex items-center gap-1.5 w-full px-2 py-1 rounded text-left hover:bg-neutral-50 dark:hover:bg-neutral-800 cursor-pointer"
      style={{ paddingLeft: `${8 + depth * 16}px` }}
    >
      <span className="text-[10px] text-[var(--adf-ui-text-subtle)] w-3 text-center shrink-0">
        {collapsed ? '\u25B6' : '\u25BC'}
      </span>
      <span
        className="flex items-center gap-1.5 flex-1 min-w-0"
        onClick={(e) => {
          e.stopPropagation()
          onNameClick(node.path, e.detail)
        }}
        onDoubleClick={() => onNameDoubleClick(node.path)}
        title="Double-click to rename folder"
      >
        <span className="text-[10px] text-[var(--adf-ui-text-subtle)] shrink-0">
          {collapsed ? '\uD83D\uDCC1' : '\uD83D\uDCC2'}
        </span>
        <span className="text-xs font-medium text-neutral-600 dark:text-neutral-400 truncate">
          {node.name}
        </span>
      </span>
      <span className="text-[10px] text-[var(--adf-ui-text-subtle)] shrink-0 ml-auto">
        {node.fileCount}
      </span>
    </button>
  )
})

export function AgentFiles() {
  const filePath = useDocumentStore((s) => s.filePath)
  const [files, setFiles] = useState<FileEntry[]>([])
  const [tables, setTables] = useState<LocalTable[]>([])
  const [dragOver, setDragOver] = useState(false)
  const dragDepthRef = useRef(0)
  const [editingPath, setEditingPath] = useState<string | null>(null)
  const [editValue, setEditValue] = useState('')
  const [renamingFolder, setRenamingFolder] = useState<string | null>(null)
  const [folderRenameValue, setFolderRenameValue] = useState('')
  const [expandedTable, setExpandedTable] = useState<string | null>(null)
  const [tableData, setTableData] = useState<{ columns: string[]; rows: Record<string, unknown>[] }>({ columns: [], rows: [] })
  const [viewingFile, setViewingFile] = useState<{ path: string; content: string; binary: boolean; meta: FileEntry } | null>(null)
  // Per agent, kept across tab switches (the dock unmounts this panel).
  // Folders start collapsed; this holds the ones the user opened.
  const [expandedDirs, setExpandedDirs] = useDockPanelState<Set<string>>('files', 'expanded', new Set())
  const [creatingFile, setCreatingFile] = useState(false)
  const [newFilePath, setNewFilePath] = useState('')
  const newFileDraft = useDraft(creatingFile && newFilePath.trim() ? `new file ${quoted(newFilePath)}` : null)
  const renameDraft = useDraft(editingPath && editValue !== editingPath ? `new name ${quoted(editValue)}` : null)
  const folderDraft = useDraft(renamingFolder && folderRenameValue !== renamingFolder.slice(renamingFolder.lastIndexOf('/') + 1) ? `new name ${quoted(folderRenameValue)}` : null)
  const [fileFilter, setFileFilter] = useDockPanelState('files', 'filter', '')
  const [sort, setSortState] = useState<FilesSort>(loadFilesSort)
  const setSort = useCallback((next: FilesSort) => { setSortState(next); saveFilesSort(next) }, [])
  const inputRef = useRef<HTMLInputElement>(null)
  const newFileInputRef = useRef<HTMLInputElement>(null)
  const folderRenameRef = useRef<HTMLInputElement>(null)
  const clickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const folderClickTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>())

  useEffect(() => {
    const timers = folderClickTimersRef.current
    return () => {
      timers.forEach(clearTimeout)
      timers.clear()
    }
  }, [filePath, fileFilter, sort])

  const toggleDir = useCallback((dirPath: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev)
      if (next.has(dirPath)) next.delete(dirPath)
      else next.add(dirPath)
      return next
    })
  }, [setExpandedDirs])

  const fetchFiles = useCallback(() => {
    openApi()?.getInternalFiles().then((result) => {
      setFiles((prev) => keepIfSame(prev, result?.files ?? []))
    })
  }, [])

  const fetchTables = useCallback(() => {
    openApi()?.listLocalTables().then((result) => {
      setTables((prev) => keepIfSame(prev, result?.tables ?? []))
    })
  }, [])

  useEffect(() => {
    fetchFiles()
    fetchTables()
    setExpandedTable(null)
  }, [filePath, fetchFiles, fetchTables])

  // Live file list: the agent, a lambda, the shell, another client or the
  // daemon API writing, deleting or renaming a file. `file_updated` is the
  // runtime's text-write event; the workspace `files` scope covers every
  // writer, binary files, deletes and renames. One refetch per burst.
  const runtime = useOpenRuntime()
  useEffect(() => {
    const refresh = createBatchedRefresh(fetchFiles, REFRESH_MS)
    const offEvent = openApi()?.onAgentEvent?.((event: AgentExecutionEvent) => {
      if (isFileUpdatedEvent(event)) refresh.trigger()
    })
    const offData = openApi()?.onWorkspaceDataChanged?.(({ scope }) => {
      if (scope === 'files') refresh.trigger()
    })
    return () => {
      refresh.cancel()
      offEvent?.()
      offData?.()
    }
  }, [fetchFiles, filePath, runtime])

  // Live refresh: workspace pushes a signal whenever tables mutate (agent
  // db_execute, lambdas, drops), so counts and expanded rows stay current.
  // Every db_execute signals, so an agent inserting in a loop costs one
  // refetch per batch, not one per row.
  const expandedTableRef = useRef(expandedTable)
  expandedTableRef.current = expandedTable
  useEffect(() => {
    const refresh = createBatchedRefresh(() => {
      fetchTables()
      const table = expandedTableRef.current
      if (table) {
        openApi()?.queryLocalTable(table, 50).then((result) => {
          if (result) setTableData({ columns: result.columns, rows: result.rows })
        })
      }
    }, REFRESH_MS)
    const unsubscribe = openApi()?.onWorkspaceDataChanged?.(({ scope }) => {
      if (scope === 'tables') refresh.trigger()
    })
    return () => {
      refresh.cancel()
      unsubscribe?.()
    }
  }, [fetchTables, runtime])

  useEffect(() => {
    if (editingPath && inputRef.current) {
      inputRef.current.focus()
      inputRef.current.select()
    }
  }, [editingPath])

  useEffect(() => {
    if (renamingFolder && folderRenameRef.current) {
      folderRenameRef.current.focus()
      folderRenameRef.current.select()
    }
  }, [renamingFolder])

  useEffect(() => {
    if (creatingFile && newFileInputRef.current) {
      newFileInputRef.current.focus()
    }
  }, [creatingFile])

  const handleCreateFile = async () => {
    const trimmed = newFilePath.trim()
    if (!trimmed) {
      setCreatingFile(false)
      setNewFilePath('')
      return
    }
    await writeDraft(newFileDraft, async () => {
      if (!agentIsSettled(`New file ${quoted(trimmed)}`)) return false
      // A name that is taken gets a number: without `unique` the empty file replaces the one that is there.
      const result = await openApi()?.uploadFile(trimmed, new Uint8Array(), undefined, { unique: true })
      if (result?.success === false) throw new Error('The file was not created.')
      setCreatingFile(false)
      setNewFilePath('')
      fetchFiles()
      return true
    })
  }

  const handleDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault()
    dragDepthRef.current = 0
    setDragOver(false)

    // Reading takes time: what is left when another agent is opened is not added to that one.
    const view = captureAgentView()
    const add = async (path: string, file: File): Promise<boolean> => {
      const content = new Uint8Array(await file.arrayBuffer())
      if (!agentIsSettled(`Files from ${quoted(path)} on`, view)) return false
      // Choose collision-free names in the backend, including across concurrent drops.
      await openApi()?.uploadFile(path, content, file.type || undefined, { unique: true })
      return true
    }

    // Collect all files with relative paths (handles directories)
    const items = Array.from(e.dataTransfer.items)
    const entries = items
      .map((item) => item.webkitGetAsEntry?.())
      .filter((entry): entry is FileSystemEntry => entry != null)

    if (entries.length > 0) {
      const allFiles: { path: string; file: File }[] = []
      const readEntry = (entry: FileSystemEntry, prefix: string): Promise<void> => {
        if (entry.isFile) {
          return new Promise((resolve) => {
            (entry as FileSystemFileEntry).file((file) => {
              allFiles.push({ path: prefix ? `${prefix}/${entry.name}` : entry.name, file })
              resolve()
            })
          })
        }
        return new Promise((resolve) => {
          const reader = (entry as FileSystemDirectoryEntry).createReader()
          const readBatch = () => {
            reader.readEntries(async (entries) => {
              if (entries.length === 0) { resolve(); return }
              const newPrefix = prefix ? `${prefix}/${entry.name}` : entry.name
              for (const child of entries) await readEntry(child, newPrefix)
              readBatch()
            })
          }
          readBatch()
        })
      }
      for (const entry of entries) await readEntry(entry, '')
      for (const { path, file } of allFiles) {
        if (!await add(path, file)) return
      }
    } else {
      // Fallback for browsers without webkitGetAsEntry
      for (const file of Array.from(e.dataTransfer.files)) {
        if (!await add(file.name, file)) return
      }
    }
    fetchFiles()
  }, [fetchFiles])

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault()
  }, [])

  // dragenter/dragleave fire for every child element crossed, so track depth
  // and only hide the overlay once the pointer has left the panel entirely.
  const handleDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    dragDepthRef.current += 1
    if (dragDepthRef.current === 1) setDragOver(true)
  }, [])

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setDragOver(false)
  }, [])

  const handleOpenInEditor = useCallback(async (path: string) => {
    const result = await openApi()?.readInternalFile(path)
    if (result?.content != null) {
      useEditorTabsStore.getState().openTab(path, result.binary ? '' : result.content, result.binary, result.mimeType, result.revision)
    }
  }, [])

  const handleViewFile = useCallback(async (meta: FileEntry) => {
    const result = await openApi()?.readInternalFile(meta.path)
    if (result?.content != null) {
      setViewingFile({ path: meta.path, content: result.content, binary: result.binary, meta })
    }
  }, [])

  // A click previews after a pause, so a double-click opens the editor instead.
  const handleFileClick = useCallback((file: FileEntry) => {
    if (clickTimerRef.current) clearTimeout(clickTimerRef.current)
    clickTimerRef.current = setTimeout(() => { void handleViewFile(file) }, 250)
  }, [handleViewFile])

  const handleFileDoubleClick = useCallback((path: string) => {
    if (clickTimerRef.current) {
      clearTimeout(clickTimerRef.current)
      clickTimerRef.current = null
    }
    void handleOpenInEditor(path)
  }, [handleOpenInEditor])

  const handleDelete = async (path: string) => {
    if (!window.confirm(`Delete ${path}? This cannot be undone.`)) return
    await deleteAgentFile(path)
    fetchFiles()
  }

  const handleCycleProtection = async (path: string, current: FileProtectionLevel) => {
    const next: FileProtectionLevel = current === 'none' ? 'no_delete' : current === 'no_delete' ? 'read_only' : 'none'
    await openApi()?.setFileProtection(path, next)
    fetchFiles()
    setViewingFile((prev) => prev && prev.path === path ? { ...prev, meta: { ...prev.meta, protection: next } } : prev)
  }

  const handleToggleAuthorized = async (path: string, current: boolean) => {
    await openApi()?.setFileAuthorized(path, !current)
    fetchFiles()
    setViewingFile((prev) => prev && prev.path === path ? { ...prev, meta: { ...prev.meta, authorized: !current } } : prev)
  }

  const startRename = (path: string) => {
    setEditingPath(path)
    setEditValue(path)
    setRenamingFolder(null)
  }

  const startFolderRename = useCallback((folderPath: string) => {
    setRenamingFolder(folderPath)
    // Only edit the last segment (folder name), not the full path
    const lastSlash = folderPath.lastIndexOf('/')
    setFolderRenameValue(lastSlash === -1 ? folderPath : folderPath.slice(lastSlash + 1))
    setEditingPath(null)
  }, [])

  const commitRename = async () => {
    if (!editingPath || editValue === editingPath) {
      setEditingPath(null)
      return
    }
    await writeDraft(renameDraft, async () => {
      if (await renameAgentFile(editingPath, editValue)) {
        setViewingFile((prev) => prev && prev.path === editingPath ? { ...prev, path: editValue } : prev)
      } else {
        setEditValue(editingPath)
      }
      setEditingPath(null)
      fetchFiles()
      // A failed rename is said by renameAgentFile.
      return true
    })
  }

  const commitFolderRename = async () => {
    if (!renamingFolder) { setRenamingFolder(null); return }
    // Reconstruct full new path from parent prefix + edited name
    const lastSlash = renamingFolder.lastIndexOf('/')
    const newFullPath = lastSlash === -1 ? folderRenameValue : renamingFolder.slice(0, lastSlash + 1) + folderRenameValue
    if (newFullPath === renamingFolder || !folderRenameValue.trim()) {
      setRenamingFolder(null)
      return
    }
    await writeDraft(folderDraft, async () => {
      await renameAgentFolder(renamingFolder, newFullPath)
      setRenamingFolder(null)
      fetchFiles()
      return true
    })
  }

  const handleRenameKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      commitRename()
    } else if (e.key === 'Escape') {
      setEditingPath(null)
    }
  }

  const handleFolderRenameKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      commitFolderRename()
    } else if (e.key === 'Escape') {
      setRenamingFolder(null)
    }
  }

  const toggleTable = async (name: string) => {
    if (expandedTable === name) {
      setExpandedTable(null)
      return
    }
    setExpandedTable(name)
    const result = await openApi()?.queryLocalTable(name, 50)
    if (result) {
      setTableData({ columns: result.columns, rows: result.rows })
    }
  }

  const handleDropTable = async (name: string) => {
    if (!window.confirm(`Drop table ${name}? Its rows are deleted and cannot be recovered.`)) return
    await openApi()?.dropLocalTable(name)
    if (expandedTable === name) {
      setExpandedTable(null)
    }
    fetchTables()
  }

  const filterQuery = fileFilter.trim().toLowerCase()
  const filtering = filterQuery.length > 0
  const visibleFiles = useMemo(
    () => (filtering ? files.filter((f) => f.path.toLowerCase().includes(filterQuery)) : files),
    [files, filtering, filterQuery]
  )
  const onlySeededFiles = files.length > 0 && files.every((f) => SEEDED_FILES.has(f.path))
  const tree = useMemo(() => buildFileTree(visibleFiles), [visibleFiles])
  // The rows on screen. Recent: one flat list, newest change first, full paths.
  const rows = useMemo(() => sort === 'recent'
    ? sortByRecent(visibleFiles).map((file) => ({ node: { name: file.path, path: file.path, isDir: false, children: [], fileCount: 1, file } as FileNode, depth: 0 }))
    : flattenFileTree(tree, (dir) => filtering || expandedDirs.has(dir)),
  [sort, visibleFiles, tree, filtering, expandedDirs])

  const scrollRef = useRef<HTMLDivElement>(null)
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    // A file `a` and a folder `a` (holding `a/b`) can share a path.
    getItemKey: (index) => `${rows[index].node.isDir ? 'd' : 'f'}:${rows[index].node.path}`,
    overscan: 12,
  })

  const handleFolderToggle = useCallback((dirPath: string) => {
    if (!filtering) toggleDir(dirPath)
  }, [filtering, toggleDir])

  const handleFolderNameClick = useCallback((dirPath: string, clicks: number) => {
    if (filtering) return
    const pending = folderClickTimersRef.current.get(dirPath)
    clearTimeout(pending)
    if (pending && clicks === 1) toggleDir(dirPath)
    // Keep the row in place until a possible rename double-click.
    folderClickTimersRef.current.set(dirPath, setTimeout(() => {
      folderClickTimersRef.current.delete(dirPath)
      toggleDir(dirPath)
    }, 250))
  }, [filtering, toggleDir])

  const handleFolderNameDoubleClick = useCallback((dirPath: string) => {
    clearTimeout(folderClickTimersRef.current.get(dirPath))
    folderClickTimersRef.current.delete(dirPath)
    startFolderRename(dirPath)
  }, [startFolderRename])

  return (
    <div
      onDrop={handleDrop}
      onDragOver={handleDragOver}
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      className="absolute inset-0 flex flex-col min-w-0 overflow-hidden"
    >
      {/* Drop overlay: whole panel is the target, shown only mid-drag */}
      {dragOver && (
        <div className="absolute inset-2 z-10 pointer-events-none flex items-center justify-center rounded-lg border-2 border-dashed border-blue-400 bg-blue-50/90 dark:bg-blue-900/40 text-xs text-blue-600 dark:text-blue-300">
          Drop files or folders to upload
        </div>
      )}

      {/* Single header row: title · search · actions */}
      <div className="shrink-0 flex items-center gap-2 px-3 pt-2 pb-2">
        <div className="shrink-0 text-[10px] uppercase tracking-wider text-[var(--adf-ui-text-subtle)] font-medium">
          Files ({filtering ? `${visibleFiles.length}/${files.length}` : files.length})
        </div>
        <div className="relative flex-1 min-w-0">
          <svg
            width="11"
            height="11"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="absolute left-1.5 top-1/2 -translate-y-1/2 text-[var(--adf-ui-text-subtle)] pointer-events-none"
          >
            <circle cx="11" cy="11" r="7" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>
          <input
            value={fileFilter}
            onChange={(e) => setFileFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setFileFilter('')
            }}
            placeholder="Search…"
            aria-label="Search files"
            className="w-full h-6 text-xs pl-6 pr-2 border border-neutral-200 dark:border-neutral-700 rounded bg-white dark:bg-neutral-900 text-neutral-800 dark:text-neutral-200 placeholder:text-[var(--adf-ui-text-subtle)] outline-none focus:border-blue-400 min-w-0"
          />
        </div>
        <div className="flex items-center shrink-0">
          <button
            onClick={() => setSort(sort === 'name' ? 'recent' : 'name')}
            title={sort === 'name' ? 'Sorted by name. Click to sort by most recent.' : 'Sorted by most recent. Click to sort by name.'}
            aria-label={`Sort: ${sort === 'name' ? 'Name' : 'Recent'}`}
            className="h-6 px-1.5 flex items-center rounded text-[10px] font-medium text-neutral-500 dark:text-neutral-400 hover:text-neutral-800 dark:hover:text-neutral-100 hover:bg-neutral-200 dark:hover:bg-neutral-700 transition-colors cursor-pointer"
          >
            {sort === 'name' ? 'Name' : 'Recent'}
          </button>
          {sort === 'name' && !filtering && expandedDirs.size > 0 && (
            <button
              onClick={() => {
                folderClickTimersRef.current.forEach(clearTimeout)
                folderClickTimersRef.current.clear()
                setExpandedDirs(new Set())
              }}
              title="Collapse all folders"
              aria-label="Collapse all folders"
              className="w-6 h-6 flex items-center justify-center rounded text-neutral-500 dark:text-neutral-400 hover:text-neutral-800 dark:hover:text-neutral-100 hover:bg-neutral-200 dark:hover:bg-neutral-700 transition-colors cursor-pointer"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="7 20 12 15 17 20" />
                <polyline points="7 4 12 9 17 4" />
              </svg>
            </button>
          )}
          <button
            onClick={async () => {
              const result = await openApi()?.pickAndImport()
              if (result?.count) fetchFiles()
            }}
            title="Upload files or folders"
            aria-label="Upload files or folders"
            className="w-6 h-6 flex items-center justify-center rounded text-neutral-500 dark:text-neutral-400 hover:text-neutral-800 dark:hover:text-neutral-100 hover:bg-neutral-200 dark:hover:bg-neutral-700 transition-colors cursor-pointer"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="17 8 12 3 7 8" />
              <line x1="12" y1="3" x2="12" y2="15" />
            </svg>
          </button>
          <button
            onClick={() => setCreatingFile(true)}
            disabled={creatingFile}
            title="New file"
            aria-label="New file"
            className="w-6 h-6 flex items-center justify-center rounded text-neutral-500 dark:text-neutral-400 hover:text-neutral-800 dark:hover:text-neutral-100 hover:bg-neutral-200 dark:hover:bg-neutral-700 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-default"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <polyline points="14 2 14 8 20 8" />
              <line x1="12" y1="18" x2="12" y2="12" />
              <line x1="9" y1="15" x2="15" y2="15" />
            </svg>
          </button>
        </div>
      </div>

      {creatingFile && (
        <div className="flex items-center gap-1 px-3 pb-1">
          <input
            ref={newFileInputRef}
            value={newFilePath}
            onChange={(e) => setNewFilePath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleCreateFile()
              else if (e.key === 'Escape') {
                setCreatingFile(false)
                setNewFilePath('')
              }
            }}
            onBlur={handleCreateFile}
            placeholder="path/to/file.txt"
            className="flex-1 text-xs px-2 py-1 border border-blue-400 rounded bg-white dark:bg-neutral-900 text-neutral-800 dark:text-neutral-200 outline-none min-w-0"
          />
        </div>
      )}

      {/* Scrollable file list */}
      <div ref={scrollRef} className="relative flex-1 overflow-y-auto min-h-0">
      <div className="px-3 pb-3 space-y-0.5">
        <div className="relative" style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((item) => {
            const { node, depth } = rows[item.index]
            const collapsed = !filtering && !expandedDirs.has(node.path)
            return (
              <div
                key={item.key}
                data-index={item.index}
                ref={virtualizer.measureElement}
                className="absolute left-0 top-0 w-full pb-0.5"
                style={{ transform: `translateY(${item.start}px)` }}
              >
                {!node.isDir ? (
                  <FileRow file={node.file!} name={node.name} depth={depth} onClick={handleFileClick} onDoubleClick={handleFileDoubleClick} />
                ) : renamingFolder === node.path ? (
                  <div className="flex items-center gap-1.5 px-2 py-1" style={{ paddingLeft: `${8 + depth * 16}px` }}>
                    <span className="text-[10px] text-[var(--adf-ui-text-subtle)] w-3 text-center shrink-0">
                      {collapsed ? '\u25B6' : '\u25BC'}
                    </span>
                    <span className="text-[10px] text-[var(--adf-ui-text-subtle)] shrink-0">
                      {collapsed ? '\uD83D\uDCC1' : '\uD83D\uDCC2'}
                    </span>
                    <input
                      ref={folderRenameRef}
                      value={folderRenameValue}
                      onChange={(e) => setFolderRenameValue(e.target.value)}
                      onKeyDown={handleFolderRenameKeyDown}
                      onBlur={commitFolderRename}
                      className="flex-1 text-xs px-1 py-0 border border-blue-400 rounded bg-white dark:bg-neutral-900 text-neutral-800 dark:text-neutral-200 outline-none min-w-0"
                    />
                  </div>
                ) : (
                  <FolderRow
                    node={node}
                    depth={depth}
                    collapsed={collapsed}
                    onToggle={handleFolderToggle}
                    onNameClick={handleFolderNameClick}
                    onNameDoubleClick={handleFolderNameDoubleClick}
                  />
                )}
              </div>
            )
          })}
        </div>
        {files.length === 0 && (
          <div className="text-center py-2">
            <p className="text-xs text-[var(--adf-ui-text-subtle)]">
              No files yet. <DocsLink href={DOCS.files} className="!text-xs" />
            </p>
          </div>
        )}
        {onlySeededFiles && !filtering && (
          <div className="text-center pt-3 pb-1">
            <p className="text-xs text-[var(--adf-ui-text-subtle)]">
              Drop files or folders here to give the agent more to work with. <DocsLink href={DOCS.files} className="!text-xs" />
            </p>
          </div>
        )}
        {files.length > 0 && visibleFiles.length === 0 && (
          <div className="text-center py-2">
            <p className="text-xs text-[var(--adf-ui-text-subtle)]">No files match "{fileFilter.trim()}".</p>
          </div>
        )}
      </div>

      {/* Tables section */}
      {tables.length > 0 && (
        <div className="px-3 pb-3 space-y-1 border-t border-neutral-200 dark:border-neutral-700 pt-3 min-w-0">
          <div className="text-[10px] uppercase tracking-wider text-[var(--adf-ui-text-subtle)] font-medium mb-1">
            Tables ({tables.length})
          </div>
          {tables.map((table) => {
            const isExpanded = expandedTable === table.name
            return (
              <div key={table.name}>
                <div className="flex items-center group">
                  <button
                    onClick={() => toggleTable(table.name)}
                    className="flex-1 flex items-center gap-2 px-2 py-1.5 rounded hover:bg-neutral-50 dark:hover:bg-neutral-800 text-left min-w-0"
                  >
                    <span className="text-[10px] text-[var(--adf-ui-text-subtle)]">
                      {isExpanded ? '\u25BC' : '\u25B6'}
                    </span>
                    <span className="text-xs text-neutral-700 dark:text-neutral-300 flex-1 truncate font-mono">
                      {table.name}
                    </span>
                    <span className="text-[10px] text-[var(--adf-ui-text-subtle)] shrink-0">
                      {table.row_count} row{table.row_count !== 1 ? 's' : ''}
                    </span>
                  </button>
                  {table.name.startsWith('local_') && (
                  <button
                    onClick={() => handleDropTable(table.name)}
                    className="shrink-0 px-1.5 py-0.5 text-[10px] rounded opacity-0 group-hover:opacity-100 transition-opacity text-red-500 hover:bg-red-50 dark:hover:bg-red-900/30 cursor-pointer"
                    title={`Drop table ${table.name}`}
                  >
                    Drop
                  </button>
                  )}
                </div>
                {isExpanded && (
                  <div className="mt-1 mb-2 mx-1 overflow-x-auto rounded border border-neutral-200 dark:border-neutral-700">
                    {tableData.columns.length === 0 ? (
                      <div className="px-3 py-2 text-xs text-[var(--adf-ui-text-subtle)]">Empty table</div>
                    ) : (
                      <table className="w-max text-[11px]">
                        <thead>
                          <tr className="bg-neutral-50 dark:bg-neutral-800">
                            {tableData.columns.map((col) => (
                              <th
                                key={col}
                                className="px-2 py-1 text-left font-medium text-neutral-500 dark:text-neutral-400 border-b border-neutral-200 dark:border-neutral-700 whitespace-nowrap"
                              >
                                {col}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {tableData.rows.map((row, i) => (
                            <tr
                              key={i}
                              className="border-b border-neutral-100 dark:border-neutral-800 last:border-b-0"
                            >
                              {tableData.columns.map((col) => (
                                <td
                                  key={col}
                                  className="px-2 py-1 text-neutral-700 dark:text-neutral-300 whitespace-nowrap max-w-[200px] truncate"
                                  title={String(row[col] ?? '')}
                                >
                                  {String(row[col] ?? '')}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                    {table.row_count > 50 && (
                      <div className="px-2 py-1 text-[10px] text-[var(--adf-ui-text-subtle)] bg-neutral-50 dark:bg-neutral-800 border-t border-neutral-200 dark:border-neutral-700">
                        Showing first 50 of {table.row_count} rows
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
      </div>

      {/* File viewer modal */}
      <Dialog
        open={viewingFile !== null}
        onClose={() => setViewingFile(null)}
        title={viewingFile?.path ?? ''}
        wide
      >
        {viewingFile && (
          <>
            {/* Open in editor + rename (below title) */}
            <div className="mb-3 flex items-center gap-3">
              {editingPath === viewingFile.path ? (
                <input
                  ref={inputRef}
                  value={editValue}
                  onChange={(e) => setEditValue(e.target.value)}
                  onBlur={commitRename}
                  onKeyDown={handleRenameKeyDown}
                  className="w-full text-xs px-2 py-1.5 border border-blue-400 rounded bg-white dark:bg-neutral-900 text-neutral-800 dark:text-neutral-200 outline-none"
                />
              ) : (
                <>
                  <button
                      type="button"
                      onClick={() => {
                        handleOpenInEditor(viewingFile.path)
                        setViewingFile(null)
                      }}
                      aria-label="Open in editor"
                      className="flex items-center gap-1 text-[11px] text-blue-500 dark:text-blue-400 hover:underline cursor-pointer"
                    >
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M12 20h9" />
                        <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
                      </svg>
                      Open in editor
                    </button>
                  {!CORE_FILES.has(viewingFile.path) && (
                    <button
                      onClick={() => startRename(viewingFile.path)}
                      className="text-[11px] text-blue-500 dark:text-blue-400 hover:underline cursor-pointer"
                    >
                      Rename
                    </button>
                  )}
                </>
              )}
            </div>

            {/* Metadata bar */}
            <div className="flex flex-wrap gap-x-5 gap-y-1 text-[11px] text-neutral-500 dark:text-neutral-400 mb-3 pb-3 border-b border-neutral-200 dark:border-neutral-700">
              <span>
                <span className="text-[var(--adf-ui-text-subtle)]">Size</span>{' '}
                <span className="text-neutral-700 dark:text-neutral-300">{formatSize(viewingFile.meta.size)}</span>
              </span>
              {viewingFile.meta.mime_type && (
                <span>
                  <span className="text-[var(--adf-ui-text-subtle)]">Type</span>{' '}
                  <span className="text-neutral-700 dark:text-neutral-300 font-mono">{viewingFile.meta.mime_type}</span>
                </span>
              )}
              <span>
                <span className="text-[var(--adf-ui-text-subtle)]">Protection</span>{' '}
                <span className={
                  viewingFile.meta.protection === 'read_only'
                    ? 'text-red-600 dark:text-red-400'
                    : viewingFile.meta.protection === 'no_delete'
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'text-neutral-700 dark:text-neutral-300'
                }>{viewingFile.meta.protection === 'read_only' ? 'read-only' : viewingFile.meta.protection === 'no_delete' ? 'no-delete' : 'none'}</span>
              </span>
              <span>
                <span className="text-[var(--adf-ui-text-subtle)]">Authorized</span>{' '}
                <span className={viewingFile.meta.authorized ? 'text-green-600 dark:text-green-400' : 'text-neutral-700 dark:text-neutral-300'}>
                  {viewingFile.meta.authorized ? 'yes' : 'no'}
                </span>
              </span>
              <span>
                <span className="text-[var(--adf-ui-text-subtle)]">Created</span>{' '}
                <span className="text-neutral-700 dark:text-neutral-300">{formatDate(viewingFile.meta.created_at)}</span>
              </span>
              <span>
                <span className="text-[var(--adf-ui-text-subtle)]">Modified</span>{' '}
                <span className="text-neutral-700 dark:text-neutral-300">{formatDate(viewingFile.meta.updated_at)}</span>
              </span>
            </div>

            {viewingFile.binary && resolveImageMime(viewingFile.path, viewingFile.meta.mime_type) ? (
              <ImagePreview
                path={viewingFile.path}
                mime={resolveImageMime(viewingFile.path, viewingFile.meta.mime_type)!}
                size={viewingFile.meta.size}
              />
            ) : viewingFile.binary ? (
              <p className="text-sm text-neutral-500 dark:text-neutral-400">
                Binary file ({formatSize(viewingFile.meta.size)}). Cannot display inline.
              </p>
            ) : (
              <pre className="whitespace-pre-wrap overflow-auto max-h-[40vh] text-xs font-mono text-neutral-800 dark:text-neutral-200 bg-neutral-50 dark:bg-neutral-900 rounded-lg p-3 border border-neutral-200 dark:border-neutral-700">
                {viewingFile.content}
              </pre>
            )}

            {/* Actions */}
            <div className="flex items-center gap-2 mt-4 pt-3 border-t border-neutral-200 dark:border-neutral-700">
              {!CORE_FILES.has(viewingFile.path) && (
                <button
                  onClick={() => handleToggleAuthorized(viewingFile.path, viewingFile.meta.authorized)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-lg cursor-pointer ${
                    viewingFile.meta.authorized
                      ? 'bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400 border border-green-200 dark:border-green-800'
                      : 'text-neutral-700 dark:text-neutral-300 border border-neutral-300 dark:border-neutral-600 hover:bg-neutral-50 dark:hover:bg-neutral-800'
                  }`}
                  title={viewingFile.meta.authorized ? 'Click to deauthorize' : 'Click to authorize'}
                >
                  {viewingFile.meta.authorized ? 'Authorized' : 'Unauthorized'}
                </button>
              )}
              {!CORE_FILES.has(viewingFile.path) && (
                <button
                  onClick={() => handleCycleProtection(viewingFile.path, viewingFile.meta.protection)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-lg cursor-pointer ${
                    viewingFile.meta.protection === 'read_only'
                      ? 'bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-800'
                      : viewingFile.meta.protection === 'no_delete'
                      ? 'bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400 border border-amber-200 dark:border-amber-800'
                      : 'text-neutral-700 dark:text-neutral-300 border border-neutral-300 dark:border-neutral-600 hover:bg-neutral-50 dark:hover:bg-neutral-800'
                  }`}
                  title={`Click to cycle protection (current: ${viewingFile.meta.protection})`}
                >
                  Protection: {viewingFile.meta.protection === 'read_only' ? 'read-only' : viewingFile.meta.protection === 'no_delete' ? 'no-delete' : 'none'}
                </button>
              )}

              <div className="flex-1" />

              <button
                onClick={() => { void downloadAgentFile(viewingFile.path) }}
                className="px-3 py-1.5 text-xs font-medium text-neutral-700 dark:text-neutral-300 border border-neutral-300 dark:border-neutral-600 rounded-lg hover:bg-neutral-50 dark:hover:bg-neutral-800 cursor-pointer"
                title="Download file to disk"
              >
                Download
              </button>

              {!CORE_FILES.has(viewingFile.path) && (
                <button
                  onClick={() => {
                    handleDelete(viewingFile.path)
                    setViewingFile(null)
                  }}
                  disabled={viewingFile.meta.protection !== 'none'}
                  className={`px-3 py-1.5 text-xs font-medium rounded-lg ${
                    viewingFile.meta.protection !== 'none'
                      ? 'text-[var(--adf-ui-text-disabled)] border border-neutral-200 dark:border-neutral-700 cursor-not-allowed'
                      : 'text-red-600 dark:text-red-400 border border-red-200 dark:border-red-800 hover:bg-red-50 dark:hover:bg-red-900/30 cursor-pointer'
                  }`}
                  title={viewingFile.meta.protection !== 'none' ? 'Cannot delete protected files' : 'Delete file'}
                >
                  Delete
                </button>
              )}

              <button
                onClick={() => setViewingFile(null)}
                className="px-4 py-1.5 text-xs font-medium text-neutral-700 dark:text-neutral-300 border border-neutral-300 dark:border-neutral-600 rounded-lg hover:bg-neutral-50 dark:hover:bg-neutral-800 cursor-pointer"
              >
                Close
              </button>
            </div>
          </>
        )}
      </Dialog>
    </div>
  )
}
