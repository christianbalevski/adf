import { useEffect, useRef, useCallback, useState } from 'react'
import { useEditorTabsStore, isAgentSwitching } from '../../stores/editor-tabs.store'
import { useDocumentStore } from '../../stores/document.store'
import { useAppStore, selectChatInCenter, type AppState } from '../../stores/app.store'
import { useAgentStore, selectAggregateLogVersion } from '../../stores/agent.store'
import { AgentLoop } from '../agent/AgentLoop'
import { DEFAULT_OPEN_TABS } from '../../hooks/useAdfFile'
import { saveTabState } from '../../utils/editor-tab-persistence'
import { openTabsKey } from '../../hooks/useAdfFile'
import { TabBar } from './TabBar'
import { SourceEditor } from './SourceEditor'
import { BinaryFilePlaceholder } from './BinaryFilePlaceholder'
import { BrowserViewer } from './BrowserViewer'
import { LoadBoundary, LoadFailed, onDemand } from '../common/on-demand'
import { SelectionCommentArea, type SelectionGetter } from './SelectionCommentLayer'
import { ImageViewer } from './ImageViewer'
import { resolveImageMime } from '../../../shared/utils/image-files'
import { estimateTokens, formatTokenCount } from '../../utils/token-estimate'
import { confirmDiscardConflicts } from '../../utils/edit-conflict'
import { captureSaveBase, registerEditorFlush, resetEditorSaves, saveEditorTab } from '../../utils/editor-save'
import type { SaveBase } from '../../utils/edit-conflict'
import { ChangedElsewhereNotice, ExternalUpdateNotice } from './ChangedElsewhereNotice'
import { openApi, useOpenAgentKey } from '../../utils/runtime-api'
import { captureAgentView, type AgentView } from '../../utils/agent-view'
import { useCompactWebLayout } from '../../hooks/useCompactWebLayout'
import { useCompactNavigationStore } from '../../stores/compact-navigation.store'
import type { ContextMenuItem } from '../common/ContextMenu'
import { adfFileUrl } from '../../../shared/utils/file-ref'
import { CORE_FILES, deleteAgentFile, downloadAgentFile, duplicateAgentFile, renameAgentFile } from '../../utils/agent-file-actions'

// The chat shares this chunk: it must not wait for the rich-text editor.
const MarkdownEditor = onDemand(() => import('./MarkdownEditor').then((m) => m.MarkdownEditor))

const MD_EXTENSIONS = new Set(['md', 'markdown'])

const LINE_WRAP_STORAGE_KEY = 'adf-editor-line-wrap'

/**
 * Aggregate unread indicator for the center chat tab. Deliberately a heuristic,
 * not a read-receipt system: any loop's log mutating while the tab is not
 * showing means "something happened in there". Opening the tab clears it.
 * Sub-tab (per-loop) detail stays on the loop strip inside the panel.
 *
 * Perf (B1): the old version summed logVersion via a store SELECTOR, so every
 * delta of every loop (~80/s) re-rendered the whole editor subtree — and it did
 * so even in dock mode where the dot is never shown. This version does no work
 * unless the chat is in the center AND hidden AND not already flagged: it then
 * subscribes to the store (no render) and flips `unread` once, on a real
 * transition. The subscription drops the instant the dot is up or the tab is
 * shown. The seen-baseline resets on agent switch (B10: a switch must not carry
 * a stale dot), on the tab becoming visible, and on leaving center mode.
 */
function useAggregateChatUnread(chatInCenter: boolean, chatVisible: boolean, agentFilePath: string | null): boolean {
  const [unread, setUnread] = useState(false)
  const seen = useRef(0)

  // Baseline reset — clears any stale dot and re-anchors "seen" to now.
  useEffect(() => {
    seen.current = selectAggregateLogVersion(useAgentStore.getState())
    setUnread(false)
  }, [agentFilePath, chatVisible, chatInCenter])

  // Watch for a real transition, but only while the dot could actually appear.
  useEffect(() => {
    if (!chatInCenter || chatVisible || unread) return
    return useAgentStore.subscribe((s) => {
      if (selectAggregateLogVersion(s) !== seen.current) setUnread(true)
    })
  }, [chatInCenter, chatVisible, unread])

  return unread
}

export function EditorPanel() {
  const compact = useCompactWebLayout()
  // The editor owns read/edit state. Its mobile controls share the file bar.
  const [markdownActions, setMarkdownActions] = useState<HTMLSpanElement | null>(null)
  const tabs = useEditorTabsStore((s) => s.tabs)
  const activeTabPath = useEditorTabsStore((s) => s.activeTabPath)
  const setActiveTab = useEditorTabsStore((s) => s.setActiveTab)
  const closeTab = useEditorTabsStore((s) => s.closeTab)
  const updateTabContent = useEditorTabsStore((s) => s.updateTabContent)
  const reloadBrowserTab = useEditorTabsStore((s) => s.reloadBrowserTab)
  const conflictFocusSeq = useEditorTabsStore((s) => s.conflictFocusSeq)

  // Chat-in-center: the Loops panel becomes a pinned first stage tab, peer to
  // the documents and the browser. Same AgentLoop component the dock mounts —
  // all its state is in stores, so the move is purely a change of mount point.
  const storedChatInCenter = useAppStore(selectChatInCenter)
  const chatInCenter = compact || storedChatInCenter
  const storedChatTabActive = useAppStore((s: AppState) => s.centerChatTabActive)
  const storedSetChatTabActive = useAppStore((s: AppState) => s.setCenterChatTabActive)
  const compactChatTabActive = useCompactNavigationStore(s => s.chatTabActive)
  const centerChatTabActive = compact ? compactChatTabActive : storedChatTabActive
  const setCenterChatTabActive = storedSetChatTabActive
  const agentFilePath = useDocumentStore((s) => s.filePath)
  const viewGeneration = useDocumentStore((s) => s.viewGeneration)
  const runtimeId = useDocumentStore((s) => s.runtimeId)
  const showChat = chatInCenter && centerChatTabActive
  const chatUnread = useAggregateChatUnread(chatInCenter, showChat, agentFilePath)

  const selectFileTab = useCallback((path: string) => {
    setCenterChatTabActive(false)
    setActiveTab(path)
  }, [setActiveTab, setCenterChatTabActive])

  // Closing the chat tab is not a destroy — the chat has exactly two homes, so
  // the X means "send it back to the dock". setChatPlacement('side') runs the
  // same reveal the header affordance does, so the chat is never left nowhere.
  const setChatPlacement = useAppStore((s: AppState) => s.setChatPlacement)
  const chatTab = chatInCenter
    ? {
        active: centerChatTabActive,
        unread: chatUnread,
        onSelect: () => setCenterChatTabActive(true),
        onClose: compact ? undefined : () => setChatPlacement('side')
      }
    : undefined

  // A file opened from anywhere else — the sidebar, the Files panel, the agent's
  // browser — has to take the stage, or the click looks like it did nothing.
  // Three exemptions: an agent switch (restoring the incoming agent's tabs is not
  // the user asking for a file), a close (activeTabPath moving because a tab
  // went away must not yank the user off the chat) and a rename.
  useEffect(() => {
    return useEditorTabsStore.subscribe((state, prev) => {
      if (
        state.activeTabPath &&
        state.activeTabPath !== prev.activeTabPath &&
        state.tabs.length >= prev.tabs.length &&
        // A rename moves the active tab to a new path without opening anything.
        (state.tabs.length > prev.tabs.length || prev.tabs.some((t) => t.path === state.activeTabPath)) &&
        !isAgentSwitching()
      ) {
        setCenterChatTabActive(false)
      }
    })
  }, [setCenterChatTabActive])

  const activeTab = tabs.find((t) => t.path === activeTabPath) ?? null
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // `owner` is the agent this text belongs to. writeInternalFile has no agent
  // argument — it lands in whatever workspace main has open when it arrives —
  // so a save that outlives its agent has to be dropped, not delivered.
  // `base` (W3-F): the revision and text the edit started from, taken when
  // the save is scheduled, so a save delivered after its tab closed still
  // names it.
  const pendingSaveRef = useRef<{ path: string; content: string; owner: string | null; base: SaveBase; view: AgentView } | null>(null)
  const editorFlushRef = useRef<(() => void) | null>(null)
  // The open text editor's selection, for commenting on it.
  const editorSelectionRef = useRef<SelectionGetter | null>(null)
  const openAgent = useOpenAgentKey()

  const [lineWrap, setLineWrap] = useState(() => localStorage.getItem(LINE_WRAP_STORAGE_KEY) !== '0')
  const toggleLineWrap = useCallback(() => {
    setLineWrap((prev) => {
      localStorage.setItem(LINE_WRAP_STORAGE_KEY, prev ? '0' : '1')
      return !prev
    })
  }, [])

  const cancelPendingSave = useCallback(() => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    saveTimerRef.current = null
    pendingSaveRef.current = null
  }, [])

  // Debounced auto-save
  const scheduleSave = useCallback((path: string, content: string) => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    // Mid-switch the workspace under us is already (or about to be) the next
    // agent's, and nothing here can reach the outgoing one — the edit is dropped
    // rather than written into a file it doesn't belong to.
    if (isAgentSwitching()) {
      pendingSaveRef.current = null
      saveTimerRef.current = null
      return
    }
    const owner = useDocumentStore.getState().filePath
    const view = captureAgentView()
    const previous = pendingSaveRef.current
    const base = previous && previous.path === path && previous.view.viewGeneration === view.viewGeneration ? previous.base : captureSaveBase(path)
    pendingSaveRef.current = { path, content, owner, base, view }
    saveTimerRef.current = setTimeout(() => {
      pendingSaveRef.current = null
      saveTimerRef.current = null
      void performSave(path, content, owner, base, view)
    }, 300)
  }, [])

  // README.md is the only file with a dedicated store/IPC pair — it backs the
  // document store the rest of the UI reads. Every other workspace file,
  // mind.md and soul.md included, round-trips through the generic
  // internal-file path and stays in sync via `file_updated`.
  //
  // W3-F: each save goes over the revision the edit started from. Someone
  // else's write since then refuses it, and the tab shows the "changed
  // elsewhere" notice with the user's text kept (editor-save.ts). Dropped
  // when the agent moved on between scheduling and delivery: writing then
  // would put one agent's text into another agent's file.
  const performSave = useCallback((path: string, content: string, owner: string | null, base?: SaveBase, view?: AgentView) => {
    return saveEditorTab(path, content, owner, base, view)
  }, [])

  // The save waiting for its debounce, delivered now over its own base (all
  // of them, or only `path`'s).
  const deliverPending = useCallback((path?: string) => {
    const pending = pendingSaveRef.current
    if (!pending || (path !== undefined && pending.path !== path)) return undefined
    cancelPendingSave()
    return performSave(pending.path, pending.content, pending.owner, pending.base, pending.view)
  }, [cancelPendingSave, performSave])

  // Ctrl+S / File > Save (App.tsx): the debounced save now, else the active tab
  // if it has unsaved text. With a path (saveFileNow): only that file's.
  const flushSaves = useCallback((path?: string) => {
    editorFlushRef.current?.()
    const delivered = deliverPending(path)
    if (delivered || path !== undefined) return delivered
    const store = useEditorTabsStore.getState()
    const active = store.tabs.find((t) => t.path === store.activeTabPath)
    if (active && active.kind === 'file' && active.isDirty && !active.conflict) return performSave(active.path, active.content, useDocumentStore.getState().filePath)
  }, [deliverPending, performSave])
  useEffect(() => registerEditorFlush(flushSaves), [flushSaves])

  // What this window's saves produced belongs to the agent they were for.
  useEffect(() => { resetEditorSaves() }, [viewGeneration, runtimeId])

  // Closing a tab: unsaved text under a notice is not dropped without asking;
  // a save still waiting for its debounce goes out now, over its own base
  // (a refusal brings the tab back with the notice).
  const handleCloseTab = useCallback((path: string) => {
    const tab = useEditorTabsStore.getState().tabs.find((t) => t.path === path)
    if (tab?.conflict && !confirmDiscardConflicts([path])) return
    if (!tab?.conflict) void deliverPending(path)
    else if (pendingSaveRef.current?.path === path) cancelPendingSave()
    closeTab(path)
  }, [closeTab, deliverPending, cancelPendingSave])

  // The tab menu. The file operations are the Files panel's (agent-file-actions).
  const tabMenuItems = useCallback((tab: (typeof tabs)[number], rename: () => void): ContextMenuItem[] => {
    const all = useEditorTabsStore.getState().tabs
    const index = all.findIndex((t) => t.path === tab.path)
    const closeEach = (paths: string[]) => paths.forEach(handleCloseTab)
    const closeItems: ContextMenuItem[] = [
      { label: 'Close', onSelect: () => handleCloseTab(tab.path) },
      { label: 'Close others', disabled: all.length < 2, onSelect: () => closeEach(all.filter((t) => t.path !== tab.path).map((t) => t.path)) },
      { label: 'Close to the right', disabled: index === all.length - 1, onSelect: () => closeEach(all.slice(index + 1).map((t) => t.path)) },
      { label: 'Close all', onSelect: () => closeEach(all.map((t) => t.path)) },
    ]
    if (tab.kind !== 'file') return closeItems
    const core = CORE_FILES.has(tab.path) ? `${tab.path} is a core file of the agent.` : undefined
    return [
      ...closeItems,
      {
        label: 'Rename…', separatorBefore: true, onSelect: rename,
        disabled: !!core || !!tab.conflict,
        hint: core ?? (tab.conflict ? 'Resolve the change notice first.' : undefined),
      },
      { label: 'Duplicate', onSelect: () => { void duplicateAgentFile(tab.path) } },
      { label: 'Download', onSelect: () => { void downloadAgentFile(tab.path) } },
      { label: 'Copy path', separatorBefore: true, onSelect: () => { void navigator.clipboard.writeText(tab.path) } },
      { label: 'Copy link', onSelect: () => { void navigator.clipboard.writeText(adfFileUrl(tab.path)) } },
      {
        label: 'Delete…', separatorBefore: true, danger: true, disabled: !!core, hint: core,
        onSelect: () => {
          if (window.confirm(`Delete ${tab.path}? This cannot be undone.`)) void deleteAgentFile(tab.path)
        },
      },
    ]
  }, [handleCloseTab])

  // The notice's answers. Reload: their text (read again when the refusal did
  // not carry it). Overwrite: save this text over their revision now.
  const reloadTheirs = useCallback(async (path: string) => {
    const tab = useEditorTabsStore.getState().tabs.find((t) => t.path === path)
    if (!tab?.conflict) return
    let theirs: { content: string; revision?: number } | undefined
    if (tab.conflict.content === null) {
      const read = path === 'README.md' ? await openApi()?.getDocument() : await openApi()?.readInternalFile(path)
      if (read?.content == null) return
      theirs = { content: read.content, revision: read.revision }
    }
    useEditorTabsStore.getState().resolveTabConflict(path, 'reload', theirs)
    if (path === 'README.md') {
      const content = useEditorTabsStore.getState().tabs.find((t) => t.path === path)?.content
      if (content !== undefined) useDocumentStore.getState().setDocumentContent(content)
    }
  }, [])
  const keepMine = useCallback((path: string) => {
    const store = useEditorTabsStore.getState()
    store.resolveTabConflict(path, 'keep')
    const content = store.tabs.find((t) => t.path === path)?.content
    if (content === undefined) return
    if (path === 'README.md') useDocumentStore.getState().setDocumentContent(content)
    performSave(path, content, useDocumentStore.getState().filePath)
  }, [performSave])
  // "Updated by … · Undo": the text the tab showed before goes back in as an
  // unsaved edit over their revision, and is saved like any other edit.
  const undoReplace = useCallback((path: string) => {
    const previous = useEditorTabsStore.getState().undoExternalReplace(path)
    if (previous === null) return
    if (path === 'README.md') useDocumentStore.getState().setDocumentContent(previous)
    performSave(path, previous, useDocumentStore.getState().filePath)
  }, [performSave])

  // Handle content changes from editors
  const handleChange = useCallback((path: string, content: string) => {
    // An editor teardown flush can land after the tab set was swapped for the
    // incoming agent. That text belongs to the outgoing agent and there is
    // nowhere left to put it: the store no longer holds its tab and the write
    // path can't address its workspace. Dropping the edit is the only option
    // that doesn't corrupt the other agent's file.
    if (isAgentSwitching()) return

    updateTabContent(path, content)

    // Sync README.md changes to the document store
    if (path === 'README.md') {
      useDocumentStore.getState().setDocumentContent(content)
    }

    scheduleSave(path, content)
  }, [updateTabContent, scheduleSave])

  // Sync document store changes back to the README.md tab
  useEffect(() => {
    const unsub = useDocumentStore.subscribe((state, prev) => {
      if (state.documentContent !== prev.documentContent) {
        const tabStore = useEditorTabsStore.getState()
        const docTab = tabStore.tabs.find((t) => t.path === 'README.md')
        if (docTab && docTab.content !== state.documentContent) {
          // W3-F: the revision and writer document_updated carried, when this change came from one.
          const meta = state.documentRevision !== prev.documentRevision ? { revision: state.documentRevision, writer: state.documentWriter } : undefined
          tabStore.updateTabFromExternal('README.md', state.documentContent, meta)
        }
      }
    })
    return unsub
  }, [])

  // Open the core set from the empty state. README's content is already in
  // the document store; the rest is read on demand and skipped if the agent
  // doesn't have it. README opens last in focus order regardless, since openTab
  // focuses whatever it opened most recently.
  const restoreCoreFiles = useCallback(async () => {
    const tabStore = useEditorTabsStore.getState()
    for (const path of DEFAULT_OPEN_TABS) {
      if (path === 'README.md') {
        const doc = useDocumentStore.getState()
        tabStore.openTab('README.md', doc.documentContent, false, undefined, doc.documentRevision)
        continue
      }
      try {
        const file = await openApi()?.readInternalFile(path)
        if (file?.content != null) {
          tabStore.openTab(path, file.binary ? '' : file.content, file.binary, file.mimeType, file.revision)
        }
      } catch { /* file gone — skip it */ }
    }
    tabStore.setActiveTab('README.md')
  }, [])

  // An agent write to a file we have a save queued for supersedes that save: the
  // tab (and the editor) already show the agent's text, so delivering our older
  // copy would silently revert it and leave the two out of sync.
  useEffect(() => {
    return useEditorTabsStore.subscribe((state, prev) => {
      const mark = state.lastExternalWrite
      if (!mark || mark === prev.lastExternalWrite) return
      if (pendingSaveRef.current?.path === mark.path) cancelPendingSave()
    })
  }, [cancelPendingSave])

  // Flush pending saves on unmount. Editors flush their own debounce as they tear
  // down, which lands here — writing it out is the last chance before the timer dies.
  useEffect(() => {
    return () => { void deliverPending() }
  }, [deliverPending])

  // Persist the open-tab set per agent so returning to an agent (or
  // restarting the app) restores the same tabs (the Computer tab too). saveOpenTabs dedupes, so
  // per-keystroke store notifications don't hit localStorage.
  useEffect(() => {
    return useEditorTabsStore.subscribe((state) => {
      // Its path on This computer; runtime and path on another runtime (useAdfFile tabsKey).
      const agentFilePath = openTabsKey()
      if (!agentFilePath) return
      saveTabState(agentFilePath, state)
    })
  }, [])

  // Chat tab selected — the stage shows the Loops panel instead of an editor.
  // Keyed by agent only (B5): a width toggle must NOT remount, or it would
  // discard the active loop tab, staged attachments, and expansion state and
  // refetch history. Width now reflows live (LoopStream reads
  // selectChatColumnCapped and re-measures the virtualiser itself); the mount
  // resets only when the agent changes.
  if (showChat) {
    const files = <TabBar
          // The chat holds the stage, so no file tab may also look selected —
          // the editor's own activeTabPath is untouched and comes back on exit.
          tabs={tabs}
          activeTabPath={null}
          onSelect={selectFileTab}
          onClose={handleCloseTab}
          onReload={reloadBrowserTab}
          chatTab={chatTab}
          menuItems={tabMenuItems}
          onRename={renameAgentFile}
        />
    return (
      <div className="h-full flex flex-col">
        {!compact && files}
        <div className="flex-1 min-h-0">
          <AgentLoop key={`center:${viewGeneration}`} files={compact && tabs.length > 0 ? files : undefined} />
        </div>
      </div>
    )
  }

  // Empty state. Closing every tab persists an empty set and is respected on
  // the next open (see loadFileContents), so this is a state the user can stay
  // in — it needs a way back that doesn't require finding the Files tab.
  if (!activeTab) {
    return (
      <div className="h-full flex flex-col">
        <TabBar tabs={tabs} activeTabPath={activeTabPath} onSelect={selectFileTab} onClose={handleCloseTab} chatTab={chatTab} />
        <div className="flex-1 flex flex-col items-center justify-center gap-3">
          <span className="text-[var(--adf-ui-text-subtle)] text-sm">No file open</span>
          <button
            onClick={restoreCoreFiles}
            className="px-3 py-1.5 text-xs font-medium rounded-md border border-neutral-200 dark:border-neutral-700 text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            Open core files
          </button>
        </div>
      </div>
    )
  }

  const isMarkdown = MD_EXTENSIONS.has(activeTab.extension)
  const mobileMarkdown = compact && isMarkdown && activeTab.kind === 'file' && !activeTab.isBinary
  // Only files main already classed as binary: an image tab is read-only, and
  // nothing a text editor can open should lose its editor to a mime string.
  const imageMime = activeTab.kind === 'file' && activeTab.isBinary
    ? resolveImageMime(activeTab.path, activeTab.mimeType)
    : null
  // Text files only — one overlay here covers every editor mode (rich, source, code).
  const showTokens = activeTab.kind === 'file' && !activeTab.isBinary && !mobileMarkdown

  return (
    <div className="h-full flex flex-col">
      <TabBar tabs={tabs} activeTabPath={activeTabPath} onSelect={selectFileTab} onClose={handleCloseTab} onReload={reloadBrowserTab}
        chatTab={chatTab} menuItems={tabMenuItems} onRename={renameAgentFile} markdownActions={mobileMarkdown ? setMarkdownActions : undefined} />
      {activeTab.conflict && (
        <ChangedElsewhereNotice
          what={activeTab.path}
          writer={activeTab.conflict.writer}
          focusSeq={conflictFocusSeq}
          onReload={() => { void reloadTheirs(activeTab.path) }}
          onKeep={() => keepMine(activeTab.path)}
          mine={activeTab.content}
          theirs={activeTab.conflict.content}
        />
      )}
      {!activeTab.conflict && activeTab.replaced && (
        <ExternalUpdateNotice
          writer={activeTab.replaced.writer}
          seq={activeTab.replaced.seq}
          onUndo={() => undoReplace(activeTab.path)}
          onDismiss={() => useEditorTabsStore.getState().dismissExternalReplace(activeTab.path)}
        />
      )}
      <SelectionCommentArea
        key={`${openAgent ?? ''}\n${activeTab.path}`}
        agentKey={openAgent}
        path={activeTab.path}
        getSelectionRef={editorSelectionRef}
        className="flex-1 overflow-hidden relative"
      >
        {activeTab.kind === 'browser' && activeTab.browserMeta ? (
          <BrowserViewer key={activeTab.path} meta={activeTab.browserMeta} reloadNonce={activeTab.browserMeta.reloadNonce} />
        ) : imageMime ? (
          <ImageViewer key={activeTab.path} filePath={activeTab.path} mime={imageMime} />
        ) : activeTab.isBinary ? (
          <BinaryFilePlaceholder filePath={activeTab.path} />
        ) : isMarkdown ? (
          <LoadBoundary
            reload={MarkdownEditor.reload}
            loading={<div className="h-full bg-white dark:bg-neutral-900" />}
            failed={(retry) => <div className="flex h-full items-center justify-center p-4"><LoadFailed what="The editor" retry={retry} /></div>}
          >
            <MarkdownEditor
              key={activeTab.path}
              mobileActions={mobileMarkdown ? markdownActions : undefined}
              filePath={activeTab.path}
              content={activeTab.content}
              flushRef={editorFlushRef}
              selectionRef={editorSelectionRef}
              onChange={(content) => handleChange(activeTab.path, content)}
            />
          </LoadBoundary>
        ) : (
          <div className="relative h-full">
            <SourceEditor
              key={activeTab.path}
              filePath={activeTab.path}
              content={activeTab.content}
              flushRef={editorFlushRef}
              selectionRef={editorSelectionRef}
              onChange={(content) => handleChange(activeTab.path, content)}
              lineWrap={lineWrap}
            />
            <button
              onClick={toggleLineWrap}
              title={lineWrap ? 'Line wrap on — click to disable' : 'Line wrap off — click to enable'}
              aria-pressed={lineWrap}
              className={`absolute top-1.5 right-4 z-10 px-1.5 py-0.5 rounded text-[10px] font-mono font-medium border transition-colors ${
                lineWrap
                  ? 'bg-blue-50 dark:bg-blue-900/40 border-blue-300 dark:border-blue-700 text-blue-600 dark:text-blue-300'
                  : 'bg-white/80 dark:bg-neutral-800/80 border-neutral-200 dark:border-neutral-700 text-[var(--adf-ui-text-subtle)] hover:text-neutral-600 dark:hover:text-neutral-300'
              }`}
            >
              wrap
            </button>
          </div>
        )}
        {showTokens && (
          <div
            aria-label={`${activeTab.content.length.toLocaleString()} characters — token count is an estimate`}
            // Decoration only: it sits over CodeMirror's horizontal scrollbar, so
            // it must never swallow a drag on it.
            className="pointer-events-none absolute bottom-1.5 right-4 z-10 select-none px-1.5 py-0.5 rounded text-[10px] font-mono bg-white/80 dark:bg-neutral-800/80 border border-neutral-200 dark:border-neutral-700 text-[var(--adf-ui-text-subtle)]"
          >
            ~{formatTokenCount(estimateTokens(activeTab.content))} tokens
          </div>
        )}
      </SelectionCommentArea>
    </div>
  )
}
