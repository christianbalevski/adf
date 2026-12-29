import type { AppSettings } from '../types/ipc.types'

/**
 * Settings key classes for Studio and the ADF daemon
 * (docs/design/daemon-backend.md §4.1).
 *
 * Each file has one writer (§4.2):
 *
 * - **Client** keys are Studio presentation and Studio-host behaviour. They
 *   live in `studio-client-settings.json` in Studio's userData, written by
 *   Studio main only, and never reach the daemon.
 * - **Backend** keys are read by the runtime, providers, MCP, adapters, mesh,
 *   review, compute or tracked directories. They live in the daemon's
 *   settings file and are read and written through `GET/PATCH /settings` and
 *   the dedicated routes. Studio main MUST NOT cache a backend key across
 *   calls: the daemon (and the CLI) can change it at any time,
 *   so a cached copy goes stale without any signal.
 *
 * The third class of §4.1, backend selection (`keepDaemonRunning`,
 * remote URL and token), is not an `adf-settings.json` key at all; it lives in
 * `studio-backend.json` (src/main/backend/backend-config.ts).
 *
 * Every key read anywhere in `src/` MUST be in exactly one of the two lists
 * (tests/backend/settings-key-classes.test.ts), and every `AppSettings` member
 * MUST be classified (the compile-time check at the bottom of this file).
 */

export const CLIENT_SETTINGS_KEYS = [
  'theme',
  'uiFont',
  'uiFontCustom',
  // One-shot marker of migrateUiFontSystemDefault (settings-migrations.ts:101-117).
  // That migration MUST run on studio-client-settings.json
  // (W2-C): the daemon's file never holds uiFont.
  'uiFontSystemDefaultApplied',
  'uiScale',
  'agentAvatars',
  // Carries `burnTotals`: the fleet-burn handler reads it from
  // the client file and passes it to the daemon route as a parameter.
  'fleetMapState',
  // The renderer writes fleetGroups, fleetStewards and fleetMapState through
  // setSettings; all three are AppSettings members.
  'fleetGroups',
  'fleetStewards',
  // The fleet map's groups, stewards and world of each runtime other than
  // This computer, by runtime id (docs/design/multi-runtime.md §7.4). Paths
  // on those runtimes.
  'runtimeFleet',
  'onboardingSharedAt',
  // GET /templates reports `migrated` from the daemon's view of this key,
  // which never changes: the TEMPLATES_LIST
  // handler MUST drop `migrated` when the client file has it set.
  'templatesMigrationSeen',
  'nativeNotificationsEnabled',
  'finishedNotificationsEnabled',
  'inAppNotificationsEnabled',
  'notificationPreviewsEnabled',
  'menuBarEnabled',
  'recentFiles',
  // Remote mode's Open Recent: paths on the remote daemon's machine, kept
  // apart from `recentFiles`, whose paths the menu touches (W5-D3).
  'remoteRecentFiles',
  // Open Recent of each runtime other than This computer, by runtime id
  // (docs/design/multi-runtime.md §7.4): paths on those computers.
  'runtimeRecentFiles',
  // The fingerprint of each remote runtime with keys above, as last seen saved
  // (multi-runtime.md §7.4): its keys follow the computer to another name.
  // Written by Studio main only.
  'runtimeFingerprints',
  'updateChecksEnabled',
  'spellcheckDownloadsEnabled',
  // The agent windows open at the last quit, for the runtime they belong to
  // (docs/design/agent-windows.md).
  'agentWindows',
] as const

export const BACKEND_SETTINGS_KEYS = [
  // Providers and agent creation defaults
  'providers',
  'defaultProviderId',
  'agentTemplate',
  'agentTemplateForChildren',
  'childTemplateId',
  'defaultTemplateId',
  'templatesMigratedAt',
  'shippedTemplatesTemperatureCleared',
  'shippedTemplatesRestrictedMethodsUpdated',
  'openrouterMandatoryReasoningModels',
  // Prompts. The daemon reads these three once at boot (daemon/index.ts:176-178);
  // §4.2 makes reading them at use a W1-A deliverable.
  'globalSystemPrompt',
  'compactionPrompt',
  'toolPrompts',
  'autoApplyPromptUpdates',
  'promptDefaultsApplied',
  'autoCompactThreshold',
  // Network opt-outs for traffic the backend starts on its own
  'remoteCatalogsEnabled',
  'providerChecksEnabled',
  // Sandbox. The daemon applies a `sandboxMaxWorkers` change at once (daemon/live-setting.ts).
  'sandboxPackages',
  'sandboxMaxWorkers',
  // Agent files
  'trackedDirectories',
  'agentsFolder',
  'maxDirectoryScanDepth',
  'reviewedAgents',
  'hostStreamBindings',
  'mcpServerAccess',
  'localModels',
  // Mesh and discovery
  'meshEnabled',
  'meshLan',
  'meshPort',
  'meshServerEnabled',
  'tailnetDiscovery',
  'meshManualPeers',
  'runtimeId',
  'runtimeAlias',
  'ownerAlias',
  'shareOwnerIdentity',
  // MCP, skills, channels, compute
  'mcpServers',
  'mcpOauthCredentials',
  // The terminal app reads it too (src/main/tui/skills/catalog.ts).
  'skillCatalogSources',
  'adapters',
  'compute',
  // Owner and runtime identity (§5). Key material never crosses HTTP
  // (SETTINGS_SECRET_KEYS, SETTINGS_WRITE_DENY_KEYS in daemon/http-api.ts).
  'ownerMnemonic',
  // How Studio stores the secrets above (src/main/services/secret-storage-policy.ts).
  'secretStoragePolicy',
  'ownerDid',
  'ownerDidSeedDerived',
  'ownerEncPublicKey',
  'ownerSeedBackupConfirmed',
  'runtimePrivateKey',
  'runtimeEncPrivateKey',
  'runtimeEncPublicKey',
  'runtimeDid',
  'runtimeDelegation',
  'legacyOwnerDids',
  'legacyRuntimeDids',
  'daemonRuntimeDid',
  'daemonRuntimeDelegation',
  // RUNTIME_KEY_MAP in daemon/daemon-identity.ts maps legacyRuntimeDids here.
  'daemonLegacyRuntimeDids',
  'trustedDaemonEncKeys',
] as const

/** Remote mode's recent files (menu.ts); never `recentFiles`. */
export const REMOTE_RECENT_FILES_KEY = 'remoteRecentFiles'

/** Each remote runtime's recent files, `{<runtime id>: string[]}` (menu.ts). */
export const RUNTIME_RECENT_FILES_KEY = 'runtimeRecentFiles'

/** The settings key of Open Recent: `recentFiles`, or `remoteRecentFiles` in remote mode. */
export function recentFilesKey(remote: boolean): 'recentFiles' | typeof REMOTE_RECENT_FILES_KEY {
  return remote ? REMOTE_RECENT_FILES_KEY : 'recentFiles'
}

export type ClientSettingsKey = (typeof CLIENT_SETTINGS_KEYS)[number]
export type BackendSettingsKey = (typeof BACKEND_SETTINGS_KEYS)[number]
export type SettingsKeyClass = 'client' | 'backend'

const CLIENT_SET: ReadonlySet<string> = new Set(CLIENT_SETTINGS_KEYS)
const BACKEND_SET: ReadonlySet<string> = new Set(BACKEND_SETTINGS_KEYS)

/** The class of a settings key, or null for a key in neither list. */
export function settingsKeyClass(key: string): SettingsKeyClass | null {
  if (CLIENT_SET.has(key)) return 'client'
  if (BACKEND_SET.has(key)) return 'backend'
  return null
}

// Compile-time check: a new AppSettings member that is in neither list makes
// `UnclassifiedAppSettingsKey` non-never, and this assignment fails to compile.
type UnclassifiedAppSettingsKey = Exclude<keyof AppSettings, ClientSettingsKey | BackendSettingsKey>
const appSettingsKeysClassified: [UnclassifiedAppSettingsKey] extends [never] ? true : UnclassifiedAppSettingsKey = true
void appSettingsKeysClassified
