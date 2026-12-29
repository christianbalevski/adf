import { isAgentWindow, openMainSettings } from '../utils/window-kind'
import { create } from 'zustand'
import { AGENT_AVATAR_MODE_DEFAULT, type AgentAvatarMode } from '../components/orbital/agent-avatar'
import type { AgentConfigSummary } from '../../shared/types/ipc.types'
import { LOCAL_RUNTIME, type RuntimeId } from '../../shared/runtime-tag'
import { LOGS_PANEL_HEIGHT_KEY, SIDEBAR_WIDTH_KEY, loadStoredSize } from '../utils/stored-size'
import { isCompactWebLayout } from '../hooks/useCompactWebLayout'
import { useCompactNavigationStore } from './compact-navigation.store'

export type RightPanel = 'overview' | 'loop' | 'inbox' | 'files' | 'agent'
export type AgentSubTab = 'config' | 'timers' | 'identity' | 'skills'
/**
 * Where the Loops chat panel is mounted. `side` = the right dock's Loops tab
 * (the original, and still the default); `center` = a pinned first tab on the
 * center stage, peer to the document/browser tabs, so a multi-loop agent gets
 * the full window width. One component, two mount points — see AgentLoop.
 */
export type ChatPlacement = 'side' | 'center'

/**
 * How wide the chat's message column is allowed to get. Only consulted in
 * `center` placement: on the stage, with both side panels collapsed, the chat
 * spans the whole window and lines get unreadably long. `comfortable` (the
 * default) caps the stream and composer to a centred reading column;
 * `full` is the un-capped, original behaviour. In `side` placement the dock
 * is already narrow, so the preference is ignored entirely.
 */
export type ChatWidth = 'comfortable' | 'full'

/**
 * Global, persisted (settings store): interface typeface. `system` (the
 * default) is the OS face; `inter-tight` is the bundled brand face; the other
 * presets are family stacks that fall back to the system stack when the face
 * is not installed.
 * `custom` reads `uiFontCustom`.
 */
export type UiFont = 'inter-tight' | 'system' | 'segoe' | 'inter' | 'roboto' | 'sf' | 'calibri' | 'verdana' | 'georgia' | 'custom'
export const UI_FONT_DEFAULT: UiFont = 'system'
export const UI_FONT_SYSTEM_STACK =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, Cantarell, sans-serif"
export const UI_FONT_STACKS: Record<Exclude<UiFont, 'custom'>, string> = {
  'inter-tight': `'Inter Tight Variable', ${UI_FONT_SYSTEM_STACK}`,
  system: UI_FONT_SYSTEM_STACK,
  segoe: `'Segoe UI Variable', 'Segoe UI', ${UI_FONT_SYSTEM_STACK}`,
  inter: `'Inter', ${UI_FONT_SYSTEM_STACK}`,
  roboto: `'Roboto', ${UI_FONT_SYSTEM_STACK}`,
  sf: `-apple-system, 'SF Pro Text', 'SF Pro Display', ${UI_FONT_SYSTEM_STACK}`,
  calibri: `'Calibri', ${UI_FONT_SYSTEM_STACK}`,
  verdana: `'Verdana', ${UI_FONT_SYSTEM_STACK}`,
  georgia: `'Georgia', serif`,
}
/**
 * Picker rows. `family` is the face to probe for on this machine (null for
 * the bundled face and the system stack, which always resolve) so the picker can flag presets
 * that would silently fall back — on Windows, Inter/SF/Roboto usually would.
 */
export const UI_FONT_PRESETS: { value: Exclude<UiFont, 'custom'>; label: string; family: string | null }[] = [
  { value: 'system', label: 'System', family: null },
  { value: 'inter-tight', label: 'Inter Tight', family: null },
  { value: 'segoe', label: 'Segoe UI', family: 'Segoe UI' },
  { value: 'inter', label: 'Inter', family: 'Inter' },
  { value: 'roboto', label: 'Roboto', family: 'Roboto' },
  { value: 'sf', label: 'SF Pro', family: 'SF Pro Text' },
  { value: 'calibri', label: 'Calibri', family: 'Calibri' },
  { value: 'verdana', label: 'Verdana', family: 'Verdana' },
  { value: 'georgia', label: 'Georgia (serif)', family: 'Georgia' },
]
export function isUiFont(value: unknown): value is UiFont {
  return value === 'custom' || UI_FONT_PRESETS.some((preset) => preset.value === value)
}
/** Resolves the `--adf-font-ui` stack for a font choice; empty custom = system. */
export function resolveUiFontStack(font: UiFont, custom: string): string {
  if (font !== 'custom') return UI_FONT_STACKS[font]
  const family = custom.trim().replace(/["']/g, '')
  return family ? `'${family}', ${UI_FONT_SYSTEM_STACK}` : UI_FONT_SYSTEM_STACK
}

/** Global, persisted (settings store): Electron zoom factor for the whole UI. */
export const UI_SCALE_OPTIONS = [0.9, 1, 1.1, 1.25] as const
export type UiScale = (typeof UI_SCALE_OPTIONS)[number]
export function isUiScale(value: unknown): value is UiScale {
  return typeof value === 'number' && (UI_SCALE_OPTIONS as readonly number[]).includes(value)
}

/** Drag limits for the agent directory sidebar. The default is the old fixed `w-60`. */
export const SIDEBAR_WIDTH_MIN = 200
export const SIDEBAR_WIDTH_MAX = 480
export const SIDEBAR_WIDTH_DEFAULT = 240
/** Share of the window the sidebar may take, so a width saved on a big window can't crowd out a small one. */
export const SIDEBAR_MAX_VW = 40

export const LOGS_PANEL_HEIGHT_MIN = 100
export const LOGS_PANEL_HEIGHT_MAX = 600
export const LOGS_PANEL_HEIGHT_DEFAULT = 200

/** Same localStorage idiom the editor's line-wrap / open-tabs prefs use. */
const CHAT_PLACEMENT_KEY = 'adf-chat-placement'
const CHAT_WIDTH_KEY = 'adf-chat-width'
const COMPUTER_MATCH_TAB_KEY = 'adf-computer-match-tab'

/**
 * Dock and bottom-panel layout, remembered across restarts with the same
 * best-effort localStorage idiom as the panel sizes: a failed or foreign read
 * falls back to the default, a failed write just means the choice won't stick.
 */
const DOCK_TAB_KEY = 'adf-dock-tab'
const DOCK_AGENT_SUBTAB_KEY = 'adf-dock-agent-subtab'
const DOCK_COLLAPSED_KEY = 'adf-dock-collapsed'
const BOTTOM_PANEL_OPEN_KEY = 'adf-bottom-panel-open'
const BOTTOM_PANEL_TAB_KEY = 'adf-bottom-panel-tab'
const LOGS_LIVE_KEY = 'adf-logs-live'

const RIGHT_PANELS: readonly RightPanel[] = ['overview', 'loop', 'inbox', 'files', 'agent']
const AGENT_SUB_TABS: readonly AgentSubTab[] = ['config', 'timers', 'identity', 'skills']
const BOTTOM_PANEL_TABS: readonly ('logs' | 'tasks')[] = ['logs', 'tasks']

function loadChoice<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    return raw !== null && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback
  } catch {
    return fallback
  }
}

function loadFlag(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key)
    return raw === '1' ? true : raw === '0' ? false : fallback
  } catch {
    return fallback
  }
}

function saveLayoutValue(key: string, value: string | boolean): void {
  try {
    localStorage.setItem(key, typeof value === 'boolean' ? (value ? '1' : '0') : value)
  } catch { /* storage full/unavailable — non-fatal, the choice just won't stick */ }
}

function loadComputerMatchTab(): boolean {
  try {
    return localStorage.getItem(COMPUTER_MATCH_TAB_KEY) === '1'
  } catch {
    return false
  }
}

function loadChatPlacement(): ChatPlacement {
  try {
    return localStorage.getItem(CHAT_PLACEMENT_KEY) === 'center' ? 'center' : 'side'
  } catch {
    return 'side'
  }
}

function saveChatPlacement(placement: ChatPlacement): void {
  try {
    localStorage.setItem(CHAT_PLACEMENT_KEY, placement)
  } catch { /* storage full/unavailable — non-fatal, the pref just won't stick */ }
}

function loadChatWidth(): ChatWidth {
  try {
    return localStorage.getItem(CHAT_WIDTH_KEY) === 'full' ? 'full' : 'comfortable'
  } catch {
    return 'comfortable'
  }
}

function saveChatWidth(width: ChatWidth): void {
  try {
    localStorage.setItem(CHAT_WIDTH_KEY, width)
  } catch { /* storage full/unavailable — non-fatal, the pref just won't stick */ }
}
/**
 * Settings page key (settings-scopes.md §4): Studio pages, then the runtime's.
 * `general` and `backend` are older ids; SettingsPage opens Appearance (or
 * Usage, with the `usage` anchor) and Connection for them.
 */
export type SettingsSection =
  | 'connection' | 'appearance' | 'notifications' | 'updates' | 'privacy' | 'about'
  | 'agents' | 'template' | 'providers' | 'local-models' | 'packages' | 'mcps' | 'skills' | 'channels' | 'files' | 'identity' | 'networking' | 'compute' | 'usage'
  | 'general' | 'backend'

/** Main's start codes, or 'no_provider': Home has no provider ready for the next new agent. */
export type ProviderSetupReason = 'provider_missing' | 'provider_unconfigured' | 'no_provider'

export interface ProviderSetupRequest {
  reason: ProviderSetupReason
  /** The agent whose start was blocked (null when unknown, or no agent exists yet). */
  filePath: string | null
  /** Open the sheet on this provider's form (its stored key is not there) instead of the picker. */
  providerId?: string
  /** The id of the provider connected, or null when the sheet was cancelled. */
  resolve: (providerId: string | null) => void
}

export interface AppState {
  showSettings: boolean
  /**
   * Optional initial tab to focus when SettingsPage mounts. Set by
   * dashboard tile clicks via `openSettingsAt`. SettingsPage reads it
   * once on mount and clears it.
   */
  pendingSettingsSection: SettingsSection | null
  /** Optional `data-settings-anchor` inside that section to scroll into view once it renders. */
  pendingSettingsAnchor: string | null
  rightPanel: RightPanel
  agentSubTab: AgentSubTab
  /**
   * AgentConfig section title to open and scroll to once it renders (set by
   * the overview's stat popovers). The matching Section consumes it.
   */
  pendingConfigSection: string | null
  /**
   * Inner loop whose card in the Loops section to expand and scroll to (set
   * by double-clicking its tab). The matching LoopCard consumes it.
   */
  pendingConfigLoop: string | null
  /** Global, persisted: which slot the Loops chat panel is mounted in. */
  chatPlacement: ChatPlacement
  /** Global, persisted: reading-column width of the chat. Center placement only. */
  chatWidth: ChatWidth
  /** Global, persisted: the computer tab resizes the agent's screen to fill
   *  the tab (noVNC resize=remote) instead of scaling it to fit. */
  computerMatchTab: boolean
  /**
   * Center-stage tab selection for the chat tab. Only meaningful while the
   * chat is placed in the center; the editor's own `activeTabPath` keeps
   * pointing at the last file, so leaving the chat restores it untouched.
   */
  centerChatTabActive: boolean
  sidebarCollapsed: boolean
  /** Expanded width in px, committed when a drag is released. SidebarFrame mirrors it into a CSS variable. */
  sidebarWidth: number
  rightPanelCollapsed: boolean
  /** Temporary Overview rail in a narrow window. Never saved with the user's choice. */
  overviewCollapsedForWidth: boolean
  theme: 'light' | 'dark' | 'system'
  uiFont: UiFont
  uiFontCustom: string
  uiScale: UiScale
  /** Small agent avatars: the orbital, or the agent's emoji. Persisted as settings.agentAvatars. */
  agentAvatars: AgentAvatarMode
  /** settings.finishedNotificationsEnabled: 'finished' rows in the bell and their in-app notices. */
  finishedNotificationsEnabled: boolean
  /** settings.inAppNotificationsEnabled: corner notices under the bell. */
  inAppNotifications: boolean
  passwordDialogOpen: boolean
  passwordDialogFilePath: string | null
  /** FilePaths with an in-flight agent start (visible in sidebar as spinner) */
  startingFilePaths: Set<string>
  /** FilePaths with a registered but not yet completed stop (sidebar spinner) */
  stoppingFilePaths: Set<string>
  showMeshGraph: boolean
  /**
   * Home while an agent stays open: Home never closes it. The open agent's
   * nav item, opening an agent, Settings and the map leave it.
   */
  showHome: boolean
  agentReviewDialogOpen: boolean
  agentReviewSummary: AgentConfigSummary | null
  /** Open agent still needs review (dialog was dismissed) — drives the banner. */
  agentNeedsReview: boolean
  /** Post-accept warning: the .adf couldn't be moved out of a temp folder. */
  fileMoveWarning: string | null
  /**
   * A start that failed for want of a provider is parked here while the
   * provider setup sheet is up. `resolve(true)` means a provider was
   * connected and applied to the agent — the caller retries the start.
   */
  providerSetupRequest: ProviderSetupRequest | null
  /** Share dialog: null = closed; otherwise the file to feature, or '' for the whole list. */
  shareDialogFilePath: string | null
  /**
   * A message typed into the home composer, waiting for the agent it created
   * to mount. The loop panel takes it (once, by file path) and sends it
   * through its ordinary send path, so the first message goes through the
   * same start gates as any other.
   */
  pendingFirstMessage: { filePath: string; text: string; files?: File[] } | null
  /** Provider chip picked on the home strip for the next new agent; null = the app default. Session only. */
  homeProviderId: string | null
  /** Folder chip picked on the home composer for the next new agent; null = the agents folder. Session only. */
  homeFolder: string | null
  /** Runtime the next new agent is created on (home's runtime select). Session only. */
  homeRuntime: RuntimeId
  /** Unsent text in the home composer, kept across navigation. Session only. */
  homeDraft: string
  /** Files attached in the home composer, waiting for the agent that will receive them. Session only. */
  homeFiles: File[]
  /** Name the next new agent will get; null until the composer draws one. Session only. */
  homeName: string | null
  /** Template chip on the home composer; null = the default template (settings.defaultTemplateId). Session only. */
  homeTemplateId: string | null
  /** Model chosen in the provider chip; null = the provider's default model. Session only. */
  homeModelId: string | null
  /**
   * A template awaiting the owner's review (foreign or stripped file dropped into the
   * templates folder). AgentReviewDialog renders it in template mode; `onDone` gets
   * true when the owner accepted, false on cancel.
   */
  templateReview: { id: string; summary: AgentConfigSummary; onDone?: (accepted: boolean) => void; runtimeId?: RuntimeId | null } | null
  showLogsPanel: boolean
  logsAutoRefresh: boolean
  logsPanelHeight: number
  bottomPanelTab: 'logs' | 'tasks'
  shuttingDown: boolean

  setShowSettings: (show: boolean) => void
  /**
   * Open SettingsPage and jump to a specific tab on mount.
   * Used by home dashboard tile clicks.
   */
  openSettingsAt: (section: SettingsSection, anchor?: string) => void
  /** Cleared by SettingsPage after it consumes the pending section. */
  consumePendingSettingsSection: () => SettingsSection | null
  consumePendingSettingsAnchor: () => string | null
  setRightPanel: (panel: RightPanel) => void
  setAgentSubTab: (tab: AgentSubTab) => void
  setPendingConfigSection: (section: string | null) => void
  setPendingConfigLoop: (loop: string | null) => void
  /**
   * Move the chat between the dock and the center stage. Persists the choice
   * and lands the user on the chat in its new slot: to `center` it selects the
   * center chat tab (and moves the dock off its now-absent Loops tab); to
   * `side` it reveals the dock on Loops. Manual dock collapse is otherwise
   * untouched — this reveal is the same "expand to a destination" idiom
   * `expandRightPanelToTab` already uses.
   */
  setChatPlacement: (placement: ChatPlacement) => void
  /** Persisted; only observable while the chat is on the center stage. */
  setChatWidth: (width: ChatWidth) => void
  setComputerMatchTab: (on: boolean) => void
  setCenterChatTabActive: (active: boolean) => void
  /**
   * Uncollapse the right panel WITHOUT changing which tab it shows —
   * opening an agent keeps the user's current view (config, timers, inbox…)
   * and just swaps the agent context. Use expandRightPanelToTab only when
   * a specific destination is the point (e.g. founding → loop briefing).
   */
  revealRightPanel: () => void
  toggleSidebar: () => void
  setSidebarWidth: (w: number) => void
  toggleRightPanel: () => void
  setTheme: (theme: 'light' | 'dark' | 'system') => void
  setUiFont: (font: UiFont) => void
  setUiFontCustom: (family: string) => void
  setUiScale: (scale: UiScale) => void
  setAgentAvatars: (mode: AgentAvatarMode) => void
  setFinishedNotifications: (on: boolean) => void
  setInAppNotifications: (on: boolean) => void
  setPasswordDialogOpen: (open: boolean, filePath?: string | null) => void
  addStartingFilePath: (filePath: string) => void
  removeStartingFilePath: (filePath: string) => void
  addStoppingFilePath: (filePath: string) => void
  removeStoppingFilePath: (filePath: string) => void
  setShowMeshGraph: (show: boolean) => void
  setShowHome: (show: boolean) => void
  expandRightPanelToTab: (panel: RightPanel, subTab?: AgentSubTab) => void
  setAgentReviewDialog: (open: boolean, summary?: AgentConfigSummary | null) => void
  setAgentNeedsReview: (v: boolean) => void
  setFileMoveWarning: (msg: string | null) => void
  /** Clear all review state — call when a file opens or closes. */
  resetAgentReview: () => void
  /** Open the provider setup sheet; resolves when it closes (true = connected). */
  requestProviderSetup: (reason: ProviderSetupReason, filePath: string | null) => Promise<boolean>
  /** The same sheet; resolves with the connected provider's id, or null when cancelled. */
  connectProvider: (reason: ProviderSetupReason, filePath: string | null, providerId?: string) => Promise<string | null>
  /** The sheet closed: the provider connected, or null (cancelled). */
  resolveProviderSetup: (providerId: string | null) => void
  openShareDialog: (filePath?: string) => void
  setPendingFirstMessage: (pending: { filePath: string; text: string; files?: File[] } | null) => void
  /** Claim the pending message for this file; null if it belongs to another file or was taken. */
  takePendingFirstMessage: (filePath: string) => { filePath: string; text: string; files?: File[] } | null
  setHomeProviderId: (id: string | null) => void
  setHomeFolder: (folder: string | null) => void
  setHomeRuntime: (runtimeId: RuntimeId) => void
  setHomeDraft: (text: string) => void
  setHomeFiles: (files: File[]) => void
  setHomeName: (name: string | null) => void
  setHomeTemplateId: (id: string | null) => void
  setHomeModelId: (id: string | null) => void
  /** `runtimeId`: the runtime the template lives on; omitted, the open agent's. */
  openTemplateReview: (id: string, summary: AgentConfigSummary, onDone?: (accepted: boolean) => void, runtimeId?: RuntimeId | null) => void
  closeTemplateReview: (accepted: boolean) => void
  closeShareDialog: () => void
  toggleLogsPanel: () => void
  setLogsAutoRefresh: (on: boolean) => void
  setLogsPanelHeight: (h: number) => void
  setBottomPanelTab: (tab: 'logs' | 'tasks') => void
  setShuttingDown: (v: boolean) => void
}

/**
 * Whether the chat should be rendered in the center stage *right now*. The
 * fleet map replaces the center stage wholesale, so while it is open the
 * preference yields and the chat falls back to its dock tab — otherwise
 * center-mode users would lose the chat entirely on the map.
 */
export const selectChatInCenter = (s: AppState): boolean =>
  s.chatPlacement === 'center' && !s.showMeshGraph

/**
 * Whether the chat's message column + composer should be capped to a centred
 * reading width *right now*. The dock is narrow by construction, so the width
 * preference is a center-stage concern only — one selector so the layout and
 * the toggle button can never disagree about when the cap applies.
 */
export const selectChatColumnCapped = (s: AppState): boolean =>
  selectChatInCenter(s) && s.chatWidth === 'comfortable'

/**
 * Which tab the right dock should actually SHOW right now. Two corrections over
 * the raw `rightPanel`:
 *  - center placement removes the Loops tab, so a dock still parked on 'loop'
 *    falls through to 'overview';
 *  - center placement that has YIELDED to the fleet map (B6) temporarily regains
 *    its Loops tab, so it shows the chat that yielded rather than the non-loop
 *    tab parked under it — making boot-on-map and toggle-to-map agree.
 */
export const selectActiveDockPanel = (s: AppState): RightPanel => {
  const inCenter = selectChatInCenter(s)
  if (inCenter && s.rightPanel === 'loop') return 'overview'
  return s.rightPanel
}

export const selectDockCollapsed = (s: AppState): boolean =>
  s.rightPanelCollapsed || (s.overviewCollapsedForWidth && selectChatInCenter(s)
    && s.centerChatTabActive && selectActiveDockPanel(s) === 'overview')

/**
 * Whether the "promote chat to the center stage" affordance should be offered.
 * Only the dock offers it, and never while the fleet map holds the stage —
 * promoting there would send the chat to a covered stage and it would vanish
 * (B2). So: dock placement AND not on the map.
 */
export const selectCanPromoteChat = (s: AppState): boolean =>
  s.chatPlacement !== 'center' && !s.showMeshGraph

export const useAppStore = create<AppState>((set, get) => ({
  showSettings: false,
  pendingSettingsSection: null,
  pendingSettingsAnchor: null,
  // Overview first on a fresh install; after that the last tab picked
  // (persisted below). Opening another agent keeps it (revealRightPanel).
  rightPanel: loadChoice(DOCK_TAB_KEY, RIGHT_PANELS, 'overview'),
  agentSubTab: loadChoice(DOCK_AGENT_SUBTAB_KEY, AGENT_SUB_TABS, 'timers'),
  pendingConfigSection: null,
  pendingConfigLoop: null,
  chatPlacement: loadChatPlacement(),
  chatWidth: loadChatWidth(),
  computerMatchTab: loadComputerMatchTab(),
  centerChatTabActive: loadChatPlacement() === 'center',
  sidebarCollapsed: false,
  sidebarWidth: loadStoredSize(SIDEBAR_WIDTH_KEY, SIDEBAR_WIDTH_DEFAULT, SIDEBAR_WIDTH_MIN, SIDEBAR_WIDTH_MAX),
  rightPanelCollapsed: loadFlag(DOCK_COLLAPSED_KEY, false),
  overviewCollapsedForWidth: false,
  theme: 'system',
  uiFont: UI_FONT_DEFAULT,
  uiFontCustom: '',
  uiScale: 1,
  agentAvatars: AGENT_AVATAR_MODE_DEFAULT,
  finishedNotificationsEnabled: true,
  inAppNotifications: true,
  passwordDialogOpen: false,
  passwordDialogFilePath: null,
  startingFilePaths: new Set(),
  stoppingFilePaths: new Set(),
  showMeshGraph: false,
  showHome: false,
  agentReviewDialogOpen: false,
  agentReviewSummary: null,
  agentNeedsReview: false,
  fileMoveWarning: null,
  providerSetupRequest: null,
  shareDialogFilePath: null,
  pendingFirstMessage: null,
  homeProviderId: null,
  homeFolder: null,
  homeRuntime: LOCAL_RUNTIME,
  homeDraft: '',
  homeFiles: [],
  homeName: null,
  homeTemplateId: null,
  homeModelId: null,
  templateReview: null,
  showLogsPanel: loadFlag(BOTTOM_PANEL_OPEN_KEY, false),
  // Live by default: the panel polls only while it is on screen.
  logsAutoRefresh: loadFlag(LOGS_LIVE_KEY, true),
  logsPanelHeight: loadStoredSize(LOGS_PANEL_HEIGHT_KEY, LOGS_PANEL_HEIGHT_DEFAULT, LOGS_PANEL_HEIGHT_MIN, LOGS_PANEL_HEIGHT_MAX),
  bottomPanelTab: loadChoice(BOTTOM_PANEL_TAB_KEY, BOTTOM_PANEL_TABS, 'logs'),
  shuttingDown: false,

  // An agent window has no Settings: they open in the main window (agent-windows.md).
  setShowSettings: (show) => {
    if (show && isAgentWindow) { openMainSettings(); return }
    if (isCompactWebLayout()) useCompactNavigationStore.setState({ panel: null })
    set({
      showSettings: show,
      ...(show ? { showMeshGraph: false, showHome: false } : {})
    })
  },
  openSettingsAt: (section, anchor) => {
    if (isAgentWindow) { openMainSettings(section, anchor); return }
    if (isCompactWebLayout()) useCompactNavigationStore.setState({ panel: null })
    set({ showSettings: true, showMeshGraph: false, showHome: false, pendingSettingsSection: section, pendingSettingsAnchor: anchor ?? null })
  },
  consumePendingSettingsAnchor: () => {
    const current = get().pendingSettingsAnchor
    if (current) set({ pendingSettingsAnchor: null })
    return current
  },
  consumePendingSettingsSection: () => {
    const current = get().pendingSettingsSection
    if (current) set({ pendingSettingsSection: null })
    return current
  },
  setRightPanel: (panel) => {
    if (isCompactWebLayout()) { get().expandRightPanelToTab(panel); return }
    set({ rightPanel: panel, overviewCollapsedForWidth: false })
  },
  setAgentSubTab: (tab) => {
    if (isCompactWebLayout()) { useCompactNavigationStore.setState({ agentSubTab: tab }); return }
    set({ agentSubTab: tab })
  },
  setPendingConfigSection: (section) => set({ pendingConfigSection: section }),
  setPendingConfigLoop: (loop) => set({ pendingConfigLoop: loop }),
  setComputerMatchTab: (on) => {
    try {
      localStorage.setItem(COMPUTER_MATCH_TAB_KEY, on ? '1' : '0')
    } catch { /* storage full/unavailable — non-fatal, the pref just won't stick */ }
    set({ computerMatchTab: on })
  },
  setChatPlacement: (placement) => {
    if (isCompactWebLayout()) { get().expandRightPanelToTab('loop'); return }
    saveChatPlacement(placement)
    set((s) => {
      if (placement === 'center') {
        return {
          chatPlacement: placement,
          centerChatTabActive: true,
          // The dock keeps every other tab; only Loops leaves. If Loops was the
          // one showing, fall through to the next tab rather than a blank dock.
          rightPanel: s.rightPanel === 'loop' ? ('overview' as RightPanel) : s.rightPanel
        }
      }
      return {
        chatPlacement: placement,
        centerChatTabActive: false,
        rightPanel: 'loop' as RightPanel,
        rightPanelCollapsed: false
      }
    })
  },
  setChatWidth: (width) => {
    if (isCompactWebLayout()) return
    saveChatWidth(width)
    set({ chatWidth: width })
  },
  setCenterChatTabActive: (active) => {
    if (isCompactWebLayout()) { useCompactNavigationStore.setState({ chatTabActive: active, panel: null }); return }
    set({ centerChatTabActive: active })
  },
  revealRightPanel: () => {
    if (isCompactWebLayout()) {
      if (get().showMeshGraph) useCompactNavigationStore.setState({ panel: 'details' })
      return
    }
    set({ rightPanelCollapsed: false })
  },
  toggleSidebar: () => {
    if (isCompactWebLayout()) {
      useCompactNavigationStore.setState(s => ({ panel: s.panel === 'agents' ? null : 'agents' }))
      return
    }
    set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed }))
  },
  setSidebarWidth: (w) => { if (!isCompactWebLayout()) set({ sidebarWidth: w }) },
  toggleRightPanel: () => {
    if (isCompactWebLayout()) {
      useCompactNavigationStore.setState(s => ({ panel: s.panel === 'details' ? null : 'details' }))
      return
    }
    set((s) => ({ rightPanelCollapsed: !selectDockCollapsed(s), overviewCollapsedForWidth: false }))
  },
  setTheme: (theme) => set({ theme }),
  setUiFont: (uiFont) => set({ uiFont }),
  setUiFontCustom: (uiFontCustom) => set({ uiFontCustom }),
  setUiScale: (uiScale) => set({ uiScale }),
  setAgentAvatars: (agentAvatars) => set({ agentAvatars }),
  setFinishedNotifications: (finishedNotificationsEnabled) => set({ finishedNotificationsEnabled }),
  setInAppNotifications: (inAppNotifications) => set({ inAppNotifications }),
  setPasswordDialogOpen: (open, filePath) =>
    set({ passwordDialogOpen: open, passwordDialogFilePath: filePath ?? null }),
  addStartingFilePath: (filePath) =>
    set((s) => ({ startingFilePaths: new Set(s.startingFilePaths).add(filePath) })),
  removeStartingFilePath: (filePath) =>
    set((s) => {
      if (!s.startingFilePaths.has(filePath)) return s
      const next = new Set(s.startingFilePaths)
      next.delete(filePath)
      return { startingFilePaths: next }
    }),
  addStoppingFilePath: (filePath) =>
    set((s) => ({ stoppingFilePaths: new Set(s.stoppingFilePaths).add(filePath) })),
  removeStoppingFilePath: (filePath) =>
    set((s) => {
      if (!s.stoppingFilePaths.has(filePath)) return s
      const next = new Set(s.stoppingFilePaths)
      next.delete(filePath)
      return { stoppingFilePaths: next }
    }),
  setShowMeshGraph: (show) => {
    if (isCompactWebLayout()) useCompactNavigationStore.setState({ panel: null })
    set((s) => ({
      showMeshGraph: show,
      ...(show ? { showHome: false } : {}),
      // A center-mode chat yields to the dock while the map holds the stage:
      // the dock lands on its Loops tab once, as the map opens, and the tabs
      // then switch as usual (as a selector override they could not).
      ...(show && !s.showMeshGraph && s.chatPlacement === 'center' && !isCompactWebLayout() ? { rightPanel: 'loop' as const } : {}),
    }))
  },
  setShowHome: (show) => {
    if (isCompactWebLayout()) useCompactNavigationStore.setState({ panel: null })
    set(show ? { showHome: true, showSettings: false, showMeshGraph: false } : { showHome: false })
  },
  expandRightPanelToTab: (panel, subTab) => {
    if (isCompactWebLayout()) {
      if (panel === 'loop' && !get().showMeshGraph) {
        useCompactNavigationStore.setState({ panel: null, chatTabActive: true })
      } else {
        useCompactNavigationStore.setState({ panel: 'details', rightPanel: panel, ...(subTab ? { agentSubTab: subTab } : {}) })
      }
      return
    }
    set((s) => {
      // "Take me to the chat" has to land wherever the chat actually IS right
      // now, not where the raw preference says (B3). While the fleet map holds
      // the center stage, a center-mode chat has yielded to the dock's Loops
      // tab — routing to the (covered) stage tab would land the click nowhere.
      // selectChatInCenter is false in that case, so we fall through to the
      // dock branch and reveal Loops there.
      if (panel === 'loop' && selectChatInCenter(s)) {
        return { centerChatTabActive: true }
      }
      return {
        rightPanelCollapsed: false,
        overviewCollapsedForWidth: false,
        rightPanel: panel,
        ...(subTab ? { agentSubTab: subTab } : {})
      }
    })
  },
  setAgentReviewDialog: (open, summary) =>
    set((s) => ({
      agentReviewDialogOpen: open,
      // Closing without an explicit summary keeps the last one so the
      // needs-review banner can reopen the dialog without another IPC fetch.
      agentReviewSummary: summary !== undefined ? summary : s.agentReviewSummary,
      // Every open means main said the agent needs review; accept clears it.
      ...(open ? { agentNeedsReview: true } : {})
    })),
  setAgentNeedsReview: (v) => set({ agentNeedsReview: v }),
  setFileMoveWarning: (msg) => set({ fileMoveWarning: msg }),
  resetAgentReview: () =>
    set({ agentReviewDialogOpen: false, agentReviewSummary: null, agentNeedsReview: false, fileMoveWarning: null }),
  requestProviderSetup: (reason, filePath) => get().connectProvider(reason, filePath).then((id) => id !== null),
  connectProvider: (reason, filePath, providerId) =>
    new Promise<string | null>((resolve) => {
      set((s) => {
        // A second request while one is up loses: resolve it as cancelled
        // rather than stacking two sheets.
        s.providerSetupRequest?.resolve(null)
        return { providerSetupRequest: { reason, filePath, providerId, resolve } }
      })
    }),
  resolveProviderSetup: (providerId) =>
    set((s) => {
      s.providerSetupRequest?.resolve(providerId)
      return { providerSetupRequest: null }
    }),
  openShareDialog: (filePath) => set({ shareDialogFilePath: filePath ?? '' }),
  closeShareDialog: () => set({ shareDialogFilePath: null }),
  setPendingFirstMessage: (pending) => set({ pendingFirstMessage: pending }),
  setHomeProviderId: (id) => set({ homeProviderId: id }),
  setHomeFolder: (folder) => set({ homeFolder: folder }),
  // The folder, template, provider and model are that runtime's: a new runtime starts from its defaults.
  setHomeRuntime: (runtimeId) => set((s) => (s.homeRuntime === runtimeId ? s : { homeRuntime: runtimeId, homeFolder: null, homeTemplateId: null, homeProviderId: null, homeModelId: null })),
  setHomeDraft: (text) => set({ homeDraft: text }),
  setHomeFiles: (files) => set({ homeFiles: files }),
  setHomeName: (name) => set({ homeName: name }),
  setHomeTemplateId: (id) => set({ homeTemplateId: id }),
  setHomeModelId: (id) => set({ homeModelId: id }),
  openTemplateReview: (id, summary, onDone, runtimeId) => set({ templateReview: { id, summary, onDone, runtimeId } }),
  closeTemplateReview: (accepted) => {
    const current = get().templateReview
    set({ templateReview: null })
    current?.onDone?.(accepted)
  },
  takePendingFirstMessage: (filePath) => {
    const pending = get().pendingFirstMessage
    if (!pending || pending.filePath !== filePath) return null
    set({ pendingFirstMessage: null })
    return pending
  },
  toggleLogsPanel: () => set((s) => ({ showLogsPanel: !s.showLogsPanel })),
  setLogsAutoRefresh: (on) => set({ logsAutoRefresh: on }),
  setLogsPanelHeight: (h) => set({ logsPanelHeight: h }),
  setBottomPanelTab: (tab) => set({ bottomPanelTab: tab }),
  setShuttingDown: (v) => set({ shuttingDown: v })
}))

// Persisted from one place so every writer counts — setters, the chat
// placement switch, expandRightPanelToTab, the fleet map's Loops hand-off.
useAppStore.subscribe((s, prev) => {
  if (s.rightPanel !== prev.rightPanel) saveLayoutValue(DOCK_TAB_KEY, s.rightPanel)
  if (s.agentSubTab !== prev.agentSubTab) saveLayoutValue(DOCK_AGENT_SUBTAB_KEY, s.agentSubTab)
  if (s.rightPanelCollapsed !== prev.rightPanelCollapsed) saveLayoutValue(DOCK_COLLAPSED_KEY, s.rightPanelCollapsed)
  if (s.showLogsPanel !== prev.showLogsPanel) saveLayoutValue(BOTTOM_PANEL_OPEN_KEY, s.showLogsPanel)
  if (s.logsAutoRefresh !== prev.logsAutoRefresh) saveLayoutValue(LOGS_LIVE_KEY, s.logsAutoRefresh)
  if (s.bottomPanelTab !== prev.bottomPanelTab) saveLayoutValue(BOTTOM_PANEL_TAB_KEY, s.bottomPanelTab)
})
