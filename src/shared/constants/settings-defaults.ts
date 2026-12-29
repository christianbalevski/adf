import { DEFAULT_BASE_PROMPT, DEFAULT_TOOL_PROMPTS, DEFAULT_DYNAMIC_PROMPTS, DEFAULT_COMPACTION_PROMPT } from './adf-defaults'
import { withBuiltInAdapterRegistrations } from './adapter-registry'
import { cloneComputeDefaults } from './compute-defaults'
import { DEFAULT_LOCAL_MODELS_SETTINGS, LOCAL_MODELS_SETTINGS_KEY } from '../types/local-models.types'

/**
 * Full default settings store of the daemon (FileSettingsStore). Electron-free.
 *
 * Returns a fresh object on every call so callers can safely mutate nested
 * values (migrations do) without corrupting a shared module-level constant.
 */
export function createSettingsDefaults(): Record<string, unknown> {
  return {
    providers: [],
    // "Agent template": overrides only; empty = code defaults
    // (DEFAULT_AGENT_CONFIG). See src/shared/utils/agent-template.ts.
    agentTemplate: {},
    // No `childTemplateId` default on purpose: absent means children get the
    // code defaults, and its absence is also what tells AgentTemplatesService
    // the one-time `agentTemplateForChildren` migration has already run.
    theme: 'light',
    // Interface typeface preset + free-text family for 'custom'; see
    // UI_FONT_STACKS in the renderer's app.store. 'system' is the OS face;
    // stores on the old 'inter-tight' default move to it once
    // (settings-migrations).
    uiFont: 'system',
    uiFontCustom: '',
    // Electron zoom factor for the whole window (1 = 100%).
    uiScale: 1,
    // Small agent avatars: 'orbital' (generated from the DID) or 'emoji'
    // (config.icon). The home and Overview orbitals ignore it.
    agentAvatars: 'orbital',
    globalSystemPrompt: DEFAULT_BASE_PROMPT,
    // Dynamic instruction templates share the toolPrompts record (dyn_ keys)
    // so they ride the existing settings→executor plumbing.
    toolPrompts: { ...DEFAULT_TOOL_PROMPTS, ...DEFAULT_DYNAMIC_PROMPTS },
    compactionPrompt: DEFAULT_COMPACTION_PROMPT,
    // On = a release that changes any shipped prompt overwrites all three
    // prompt keys above (settings-migrations applyPromptUpdates).
    autoApplyPromptUpdates: false,
    trackedDirectories: [],
    // Empty = built-in default (Documents/adf-agents), resolved on demand.
    agentsFolder: '',
    // OS-level toasts for approvals/questions raised while no Studio window is
    // focused. On by default: an agent blocked on a human the user cannot see
    // is exactly the failure this exists to prevent.
    nativeNotificationsEnabled: true,
    // Notifications → Agent finished / In-app notices / Message previews.
    finishedNotificationsEnabled: true,
    inAppNotificationsEnabled: true,
    notificationPreviewsEnabled: true,
    // macOS menu bar icon: running agents, requests waiting on the user, and
    // today's tokens, reachable with the window closed.
    menuBarEnabled: true,
    // Owner opt-outs for traffic Studio starts on its own: the background
    // update check (GitHub Releases), the MCP / agent registry fetches (GitHub
    // raw), and provider connection checks. Off = no request; see docs/NETWORK.md.
    updateChecksEnabled: true,
    remoteCatalogsEnabled: true,
    // Automatic `GET /models` probes of configured providers (Home, provider
    // list, agent review). The explicit Test button is never gated.
    providerChecksEnabled: true,
    // Linux spell-check dictionaries come from Google's CDN; off until the
    // owner clicks Download in Settings → Privacy.
    spellcheckDownloadsEnabled: false,
    meshEnabled: true,
    meshLan: false,
    meshPort: 7295,
    maxDirectoryScanDepth: 5,
    autoCompactThreshold: 100000,
    // Global sandbox worker ceiling. 0 = automatic (half the CPU cores,
    // clamped to 4..32) — see CodeSandboxService.setMaxWorkers.
    sandboxMaxWorkers: 0,
    mcpServers: [],
    adapters: withBuiltInAdapterRegistrations(),
    reviewedAgents: [] as string[],
    sandboxPackages: [],
    compute: cloneComputeDefaults(),
    // The daemon adds the built-in local provider to `providers` itself.
    [LOCAL_MODELS_SETTINGS_KEY]: structuredClone(DEFAULT_LOCAL_MODELS_SETTINGS),
  }
}
