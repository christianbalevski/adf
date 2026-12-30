export const IPC = {
  // File operations
  FILE_OPEN: 'adf:file:open',
  FILE_SAVE: 'adf:file:save',
  FILE_CREATE: 'adf:file:create',
  // Create in the agents folder under a generated name, no save dialog.
  // The home composer: a message typed there becomes a new agent.
  FILE_CREATE_QUICK: 'adf:file:create-quick',
  // Where quick-created and claimed agents go by default (the agentsFolder
  // setting, else Documents/adf-agents); for the home folder chip.
  AGENTS_FOLDER_DEFAULT_GET: 'adf:agents-folder:default-get',
  FILE_CLOSE: 'adf:file:close',
  // The open file's agent view is shown (false: Home). Hidden, its finished turns notify.
  FILE_SET_VISIBLE: 'adf:file:set-visible',
  FILE_DELETE: 'adf:file:delete',
  FILE_CLONE: 'adf:file:clone',
  FILE_LIST_TABLES: 'adf:file:list-tables',
  FILE_RENAME: 'adf:file:rename',
  FILE_RENAMED: 'adf:file:renamed',
  FILE_GET_CURRENT: 'adf:file:get-current',
  FILE_REVEAL: 'adf:file:reveal',
  // Drag an agent out of the app: prepare a consistent snapshot of the .adf
  // (renderer -> main, invoke), then hand it to the OS drag (renderer -> main, send).
  FILE_SHARE_PREPARE: 'adf:file:share-prepare',
  FILE_SHARE_DRAG_START: 'adf:file:share-drag-start',
  // Discard a prepared snapshot at once (drag ended / sheet dismissed) instead
  // of waiting out its TTL, and the no-drag route: save the same identity-free
  // copy to a path the user picks.
  FILE_SHARE_DISCARD: 'adf:file:share-discard',
  FILE_SHARE_SAVE_AS: 'adf:file:share-save-as',

  // Document content
  DOC_GET_DOCUMENT: 'adf:doc:get-document',
  DOC_SET_DOCUMENT: 'adf:doc:set-document',
  DOC_GET_AGENT_CONFIG: 'adf:doc:get-agent-config',
  DOC_SET_AGENT_CONFIG: 'adf:doc:set-agent-config',
  // Runtime-originated config change (main -> renderer). Emitted for every
  // origin the RUNTIME owns — sys_update_config, loop_manage/the loop pool's
  // writes, anything else that goes through AssembledAgent.applyConfigChange
  // with the host fan-out enabled. Studio's own save passes
  // `notifyHost: false`, so the window that made the edit never receives its
  // own echo (origin dedup). Payload carries the file it belongs to so a
  // change landing during a file switch cannot be applied to the wrong agent.
  DOC_AGENT_CONFIG_CHANGED: 'adf:doc:agent-config-changed',
  DOC_GET_CHAT: 'adf:doc:get-chat',
  DOC_GET_CHAT_OLDER: 'adf:doc:get-chat-older',
  DOC_GET_CHAT_ARCHIVED: 'adf:doc:get-chat-archived',
  DOC_SET_CHAT: 'adf:doc:set-chat',
  DOC_CLEAR_CHAT: 'adf:doc:clear-chat',
  DOC_GET_INBOX: 'adf:doc:get-inbox',
  DOC_GET_INBOX_MESSAGE: 'adf:doc:get-inbox-message',
  DOC_CLEAR_INBOX: 'adf:doc:clear-inbox',
  DOC_GET_OUTBOX: 'adf:doc:get-outbox',
  DOC_GET_BATCH: 'adf:doc:get-batch',
  /** Document + config + status only — the batch without the parsed loop rows. */
  DOC_GET_HEADER: 'adf:doc:get-header',

  // Agent runtime
  AGENT_START: 'adf:agent:start',
  AGENT_STOP: 'adf:agent:stop',
  AGENT_STATUS: 'adf:agent:status',
  AGENT_INVOKE: 'adf:agent:invoke',
  AGENT_COMPACT: 'adf:agent:compact',
  /** End one loop's running turn; the agent stays on (the composer's Stop, Esc). */
  AGENT_INTERRUPT: 'adf:agent:interrupt',
  AGENT_RUN_COMMAND: 'adf:agent:run-command',

  // Agent events (main -> renderer)
  AGENT_EVENT: 'adf:agent:event',

  // Agent tool approval (renderer -> main)
  AGENT_TOOL_APPROVAL_RESPOND: 'adf:agent:tool-approval-respond',
  AGENT_TOOL_ALWAYS_APPROVE: 'adf:agent:tool-always-approve',
  AGENT_TOOL_APPROVE_ALL_GATED: 'adf:agent:tool-approve-all-gated',

  // Global approvals hub — pending HIL approvals across ALL agents and loops,
  // foreground and background (src/main/runtime/approval-hub.ts).
  // CHANGED carries a full snapshot; there is no incremental protocol.
  APPROVALS_LIST: 'adf:approvals:list',
  APPROVALS_CLEAR_HISTORY: 'adf:approvals:clear-history',
  APPROVALS_HISTORY: 'adf:approvals:history',
  APPROVALS_RESOLVE: 'adf:approvals:resolve',
  APPROVALS_CHANGED: 'adf:approvals:changed',
  // On-demand fetch of one pending approval's raw tool input (B8): the broadcast
  // snapshot no longer carries `input`, so the fleet map's full-context modal
  // pulls it by (filePath, approvalId) only when it opens.
  APPROVALS_GET_INPUT: 'adf:approvals:get-input',
  // Deep link from a clicked OS notification (main -> renderer). `filePath`
  // present = open that agent, the same jump the bell's row click performs;
  // absent = open the notifications panel, which is all a coalesced summary
  // ("5 approvals waiting") can meaningfully point at.
  APPROVALS_REVEAL: 'adf:approvals:reveal',
  APPROVALS_GET_PENDING_REVEAL: 'adf:approvals:get-pending-reveal',

  // Agent ask tool (renderer -> main)
  AGENT_ASK_RESPOND: 'adf:agent:ask-respond',

  // Agent suspend (renderer -> main)
  AGENT_SUSPEND_RESPOND: 'adf:agent:suspend-respond',

  // Models
  MODELS_LIST: 'adf:models:list',

  // Settings
  SETTINGS_GET: 'adf:settings:get',
  SETTINGS_SET: 'adf:settings:set',
  // Agent template extra files (blob store under <userData>/agent-template-files)
  // Agent templates: .adf files in <userData>/templates that new agents start from
  TEMPLATES_LIST: 'adf:templates:list',
  TEMPLATES_CHANGED: 'adf:templates:changed',
  TEMPLATES_MIGRATION_SEEN: 'adf:templates:migration-seen',
  TEMPLATE_CREATE: 'adf:templates:create',
  TEMPLATE_DELETE: 'adf:templates:delete',
  TEMPLATE_RESET_SHIPPED: 'adf:templates:reset-shipped',
  TEMPLATE_REVEAL: 'adf:templates:reveal',
  TEMPLATE_SET_DEFAULT: 'adf:templates:set-default',
  TEMPLATE_RENAME: 'adf:templates:rename',
  TEMPLATE_SET_META: 'adf:templates:set-meta',
  TEMPLATE_GET_CONTENTS: 'adf:templates:get-contents',
  TEMPLATE_SET_CONFIG: 'adf:templates:set-config',
  TEMPLATE_SET_FILE: 'adf:templates:set-file',
  TEMPLATE_ADD_FILES: 'adf:templates:add-files',
  TEMPLATE_REMOVE_FILE: 'adf:templates:remove-file',
  TEMPLATE_CHECK_REVIEW: 'adf:templates:check-review',
  TEMPLATE_REVIEW_ACCEPT: 'adf:templates:review-accept',

  // Tracked directories
  TRACKED_DIRS_GET: 'adf:tracked-dirs:get',
  TRACKED_DIRS_ADD: 'adf:tracked-dirs:add',
  TRACKED_DIRS_REMOVE: 'adf:tracked-dirs:remove',
  TRACKED_DIRS_SCAN: 'adf:tracked-dirs:scan',
  TRACKED_DIRS_CHANGED: 'adf:tracked-dirs:changed',

  // Mesh (inter-agent messaging)
  MESH_ENABLE: 'adf:mesh:enable',
  MESH_DISABLE: 'adf:mesh:disable',
  MESH_STATUS: 'adf:mesh:status',
  MESH_EVENT: 'adf:mesh:event',
  MESH_GET_RECENT_TOOLS: 'adf:mesh:get-recent-tools',
  MESH_PENDING_INTERACTIONS: 'adf:mesh:pending-interactions',
  MESH_FLEET_STATUS: 'adf:mesh:fleet-status',
  MESH_TOKEN_BURN: 'adf:mesh:token-burn',
  /** One round-trip for the fleet map's 5s poll: debug + fleet + burn + adapters + peers. */
  MESH_MAP_POLL: 'adf:mesh:map-poll',
  MESH_MESSAGE_AGENTS: 'adf:mesh:message-agents',
  MESH_SET_AGENT_STATE: 'adf:mesh:set-agent-state',
  MESH_FOUND_AGENT: 'adf:mesh:found-agent',

  // Background agents
  BACKGROUND_AGENT_START: 'adf:background-agent:start',
  // Array payload — the main process coalesces the per-agent event stream
  // into ~50ms batches before it reaches the renderer.
  BACKGROUND_AGENT_EVENT_BATCH: 'adf:background-agent:event-batch',
  BACKGROUND_AGENT_STATUS: 'adf:background-agent:status',
  BACKGROUND_AGENT_STOP: 'adf:background-agent:stop',
  BACKGROUND_AGENT_ASK_RESPOND: 'adf:background-agent:ask-respond',
  BACKGROUND_AGENT_TOOL_APPROVAL_RESPOND: 'adf:background-agent:tool-approval-respond',
  BACKGROUND_AGENT_ALWAYS_APPROVE: 'adf:background-agent:always-approve',

  // Directory bulk operations
  DIRECTORY_START_ALL: 'adf:directory:start-all',
  DIRECTORY_STOP_ALL: 'adf:directory:stop-all',

  // Tools
  TOOLS_DESCRIPTIONS: 'adf:tools:descriptions',

  // Token usage tracking
  TOKEN_USAGE_GET: 'adf:token-usage:get',
  TOKEN_USAGE_CLEAR: 'adf:token-usage:clear',
  TOKEN_USAGE_EXPORT: 'adf:token-usage:export',
  // Subscription usage (quota left on signed-in subscriptions)
  SUBSCRIPTION_USAGE_GET: 'adf:subscription-usage:get',
  SUBSCRIPTION_USAGE_REFRESH: 'adf:subscription-usage:refresh',
  SUBSCRIPTION_USAGE_HISTORY: 'adf:subscription-usage:history',
  SUBSCRIPTION_USAGE_CHANGED: 'adf:subscription-usage:changed',
  TOKEN_COUNT: 'adf:token:count',
  TOKEN_COUNT_BATCH: 'adf:token:count-batch',
  CONTEXT_BREAKDOWN_GET: 'adf:context:breakdown:get',

  // Home dashboard — split into independent slices so each tile loads
  // as its data becomes available, rather than blocking on the slowest one.
  DASHBOARD_QUICK_STATS: 'adf:dashboard:quick-stats',
  DASHBOARD_PROVIDER_TESTS: 'adf:dashboard:provider-tests',
  DASHBOARD_CONTAINERS: 'adf:dashboard:containers',
  DASHBOARD_AGENT_STATS: 'adf:dashboard:agent-stats',

  // Timers (renderer -> main)
  DOC_GET_TIMERS: 'adf:doc:get-timers',
  DOC_ADD_TIMER: 'adf:doc:add-timer',
  DOC_UPDATE_TIMER: 'adf:doc:update-timer',
  DOC_DELETE_TIMER: 'adf:doc:delete-timer',

  // Internal files (renderer -> main)
  DOC_GET_FILES: 'adf:doc:get-files',
  DOC_UPLOAD_FILE: 'adf:doc:upload-file',
  DOC_IMPORT_PATHS: 'adf:doc:import-paths',
  DOC_PICK_AND_IMPORT: 'adf:doc:pick-and-import',
  DOC_DELETE_INTERNAL_FILE: 'adf:doc:delete-internal-file',
  DOC_RENAME_INTERNAL_FILE: 'adf:doc:rename-internal-file',
  DOC_RENAME_FOLDER: 'adf:doc:rename-folder',
  DOC_SET_FILE_PROTECTION: 'adf:doc:set-file-protection',
  DOC_SET_FILE_AUTHORIZED: 'adf:doc:set-file-authorized',
  DOC_READ_INTERNAL_FILE: 'adf:doc:read-internal-file',
  DOC_WRITE_INTERNAL_FILE: 'adf:doc:write-internal-file',
  DOC_WRITE_INTERNAL_FILES: 'adf:doc:write-internal-files',
  DOC_DOWNLOAD_INTERNAL_FILE: 'adf:doc:download-internal-file',

  // Meta (renderer -> main)
  DOC_GET_ALL_META: 'adf:doc:get-all-meta',
  DOC_SET_META: 'adf:doc:set-meta',
  DOC_DELETE_META: 'adf:doc:delete-meta',
  DOC_SET_META_PROTECTION: 'adf:doc:set-meta-protection',

  // Logs (renderer -> main)
  DOC_GET_LOGS: 'adf:doc:get-logs',
  DOC_GET_LOGS_AFTER: 'adf:doc:get-logs-after',
  DOC_CLEAR_LOGS: 'adf:doc:clear-logs',

  // Tasks (renderer -> main)
  DOC_GET_TASKS: 'adf:doc:get-tasks',

  // Local tables (renderer -> main)
  DOC_LIST_LOCAL_TABLES: 'adf:doc:list-local-tables',
  DOC_QUERY_LOCAL_TABLE: 'adf:doc:query-local-table',
  DOC_DROP_LOCAL_TABLE: 'adf:doc:drop-local-table',

  // Workspace data-change push (main -> renderer): data of the open file mutated;
  // payload is { scope: WorkspaceDataScope } and consumers refetch.
  WORKSPACE_DATA_CHANGED: 'adf:workspace:data-changed',

  // MCP
  MCP_PROBE_SERVER: 'adf:mcp:probe-server',
  MCP_REGISTRATION_TEST: 'adf:mcp:registration-test',
  MCP_INSTALL_PACKAGE: 'adf:mcp:install-package',
  MCP_UNINSTALL_PACKAGE: 'adf:mcp:uninstall-package',
  MCP_LIST_INSTALLED: 'adf:mcp:list-installed',
  MCP_GET_SERVER_STATUS: 'adf:mcp:get-server-status',
  MCP_RESTART_SERVER: 'adf:mcp:restart-server',
  MCP_GET_SERVER_LOGS: 'adf:mcp:get-server-logs',
  MCP_INSTALL_PROGRESS: 'adf:mcp:install-progress',
  MCP_SERVER_STATUS_CHANGED: 'adf:mcp:server-status-changed',
  MCP_CREDENTIAL_SET: 'adf:mcp:credential-set',
  MCP_CREDENTIAL_GET: 'adf:mcp:credential-get',
  MCP_CREDENTIAL_LIST_FILES: 'adf:mcp:credential-list-files',
  MCP_ATTACH_SERVER: 'adf:mcp:attach-server',
  MCP_DETACH_SERVER: 'adf:mcp:detach-server',
  MCP_PICK_ADF_FILE: 'adf:mcp:pick-adf-file',
  MCP_INSTALL_PYTHON_PACKAGE: 'adf:mcp:install-python-package',
  MCP_UNINSTALL_PYTHON_PACKAGE: 'adf:mcp:uninstall-python-package',
  MCP_ENSURE_PYTHON_RUNTIME: 'adf:mcp:ensure-python-runtime',
  MCP_REGISTRY_GET: 'adf:mcp:registry-get',

  // Agent registry — bundled .adf files (registry/ at the repo root) plus the
  // live index for additions since this build. "Bring home" copies one into
  // the user's agents folder and hands it to the normal open/review flow.
  AGENT_REGISTRY_GET: 'adf:agent-registry:get',
  AGENT_REGISTRY_REFRESH: 'adf:agent-registry:refresh',
  AGENT_REGISTRY_BRING_HOME: 'adf:agent-registry:bring-home',
  // Point a NOT-open, NOT-running agent's model at a provider (provider setup
  // sheet, when the blocked agent is a background one). The open agent goes
  // through the ordinary config save.
  AGENT_MODEL_SET_FOR_FILE: 'adf:agent:model-set-for-file',
  // Phase 4 HTTP OAuth: sign out (clear the stored token) / query signed-in state.
  MCP_OAUTH_SIGNOUT: 'adf:mcp:oauth-signout',
  MCP_OAUTH_STATUS: 'adf:mcp:oauth-status',

  // Skill catalogs (main-side fetch — the renderer's CSP blocks remote origins)
  SKILLS_CATALOG_GET: 'adf:skills:catalog-get',
  SKILLS_PACKAGE_GET: 'adf:skills:package-get',

  // Compute environment
  COMPUTE_STATUS: 'adf:compute:status',
  COMPUTE_INIT: 'adf:compute:init',
  COMPUTE_STOP: 'adf:compute:stop',
  COMPUTE_DESTROY: 'adf:compute:destroy',
  COMPUTE_LIST_CONTAINERS: 'adf:compute:list-containers',
  COMPUTE_STOP_CONTAINER: 'adf:compute:stop-container',
  COMPUTE_START_CONTAINER: 'adf:compute:start-container',
  COMPUTE_DESTROY_CONTAINER: 'adf:compute:destroy-container',
  COMPUTE_REBUILD_CONTAINER: 'adf:compute:rebuild-container',
  COMPUTE_SETUP: 'adf:compute:setup',
  COMPUTE_CONTAINER_DETAIL: 'adf:compute:container-detail',
  COMPUTE_EXEC_LOG: 'adf:compute:exec-log',
  COMPUTE_CHECK_NETWORK: 'adf:compute:check-network',
  COMPUTE_TEST_EXECUTION_TARGET: 'adf:compute:test-execution-target',
  COMPUTE_BROWSER_SESSION: 'adf:compute:browser-session',
  COMPUTE_BROWSER_INFO: 'adf:compute:browser-info',
  COMPUTE_CONTAINER_PHASE: 'adf:compute:container-phase',

  // Stream bindings that run a program on the runtime's computer
  HOST_BINDINGS_LIST: 'adf:host-bindings:list',
  HOST_BINDINGS_SET: 'adf:host-bindings:set',
  // Agents that use an MCP server of the runtime's settings
  MCP_ACCESS_LIST: 'adf:mcp-access:list',
  MCP_ACCESS_SET: 'adf:mcp-access:set',

  // Local models: every operation, { op, args } (LocalModelsOps)
  LOCAL_MODELS_CALL: 'local-models:call',

  // Sandbox packages
  SANDBOX_CHECK_MISSING: 'adf:sandbox:check-missing',
  SANDBOX_INSTALL_PACKAGES: 'adf:sandbox:install-packages',
  SANDBOX_INSTALL_PROGRESS: 'adf:sandbox:install-progress',
  SANDBOX_LIST_INSTALLED: 'adf:sandbox:list-installed',

  // Identity / Keystore
  IDENTITY_SET: 'adf:identity:set',
  IDENTITY_GET: 'adf:identity:get',
  IDENTITY_DELETE: 'adf:identity:delete',
  IDENTITY_DELETE_PREFIX: 'adf:identity:delete-prefix',
  IDENTITY_LIST: 'adf:identity:list',

  // Identity password & encryption
  IDENTITY_PASSWORD_CHECK: 'adf:identity:password-check',
  IDENTITY_PASSWORD_UNLOCK: 'adf:identity:password-unlock',
  IDENTITY_PASSWORD_SET: 'adf:identity:password-set',
  IDENTITY_PASSWORD_REMOVE: 'adf:identity:password-remove',
  IDENTITY_PASSWORD_CHANGE: 'adf:identity:password-change',
  IDENTITY_LIST_ENTRIES: 'adf:identity:list-entries',
  IDENTITY_REVEAL: 'adf:identity:reveal',
  IDENTITY_WIPE_ALL: 'adf:identity:wipe-all',
  IDENTITY_GET_DID: 'adf:identity:get-did',
  IDENTITY_GENERATE_KEYS: 'adf:identity:generate-keys',
  IDENTITY_SET_CODE_ACCESS: 'adf:identity:set-code-access',

  // Owner identity (app-level mnemonic-backed identity)
  IDENTITY_OWNER_STATUS: 'adf:identity:owner:status',
  IDENTITY_OWNER_REVEAL_MNEMONIC: 'adf:identity:owner:reveal-mnemonic',
  IDENTITY_OWNER_CONFIRM_BACKUP: 'adf:identity:owner:confirm-backup',
  IDENTITY_OWNER_IMPORT: 'adf:identity:owner:import',
  IDENTITY_ATTESTATIONS_GET: 'adf:identity:attestations:get',
  IDENTITY_ATTESTATIONS_REISSUE: 'adf:identity:attestations:reissue',

  // Envelope keystore (dual-envelope secret protection, ADF_IDENTITY_SPEC)
  IDENTITY_ENVELOPE_STATUS: 'adf:identity:envelope:status',
  IDENTITY_ENVELOPE_SHARE_SET_PASSWORD: 'adf:identity:envelope:share-set-password',
  IDENTITY_ENVELOPE_SHARE_REMOVE_PASSWORD: 'adf:identity:envelope:share-remove-password',
  IDENTITY_ENVELOPE_UNLOCK_PASSWORD: 'adf:identity:envelope:unlock-password',

  // Channel Adapters
  ADAPTER_INSTALL_PACKAGE: 'adf:adapter:install-package',
  ADAPTER_UNINSTALL_PACKAGE: 'adf:adapter:uninstall-package',
  ADAPTER_LIST_INSTALLED: 'adf:adapter:list-installed',
  ADAPTER_GET_STATUS: 'adf:adapter:get-status',
  ADAPTER_RESTART: 'adf:adapter:restart',
  ADAPTER_GET_LOGS: 'adf:adapter:get-logs',
  ADAPTER_INSTALL_PROGRESS: 'adf:adapter:install-progress',
  ADAPTER_STATUS_CHANGED: 'adf:adapter:status-changed',
  ADAPTER_CREDENTIAL_SET: 'adf:adapter:credential-set',
  ADAPTER_CREDENTIAL_GET: 'adf:adapter:credential-get',
  ADAPTER_CREDENTIAL_LIST_FILES: 'adf:adapter:credential-list-files',
  ADAPTER_ATTACH: 'adf:adapter:attach',
  ADAPTER_DETACH: 'adf:adapter:detach',

  // Provider credentials (per-ADF)
  PROVIDER_CREDENTIAL_SET: 'adf:provider:credential-set',
  PROVIDER_CREDENTIAL_GET: 'adf:provider:credential-get',
  PROVIDER_CREDENTIAL_LIST_FILES: 'adf:provider:credential-list-files',
  PROVIDER_ATTACH: 'adf:provider:attach',
  PROVIDER_DETACH: 'adf:provider:detach',
  PROVIDER_AGENT_KEY_SOURCES: 'adf:provider:agent-key-sources',
  PROVIDER_TEST: 'adf:provider:test',

  // ChatGPT Subscription Auth
  CHATGPT_AUTH_START: 'adf:chatgpt-auth:start',
  CHATGPT_AUTH_STATUS: 'adf:chatgpt-auth:status',
  CHATGPT_AUTH_LOGOUT: 'adf:chatgpt-auth:logout',

  // Grok (xAI) Subscription Auth
  GROK_AUTH_START: 'adf:grok-auth:start',
  GROK_AUTH_STATUS: 'adf:grok-auth:status',
  GROK_AUTH_LOGOUT: 'adf:grok-auth:logout',

  // Claude Subscription Auth (delegated to Claude Code)
  CLAUDE_AUTH_START: 'adf:claude-auth:start',
  CLAUDE_AUTH_STATUS: 'adf:claude-auth:status',
  CLAUDE_AUTH_SUBMIT_CODE: 'adf:claude-auth:submit-code',
  CLAUDE_AUTH_CANCEL: 'adf:claude-auth:cancel',
  CLAUDE_AUTH_LOGOUT: 'adf:claude-auth:logout',
  CLAUDE_AUTH_INSTALL: 'adf:claude-auth:install',

  // Mesh HTTP server
  MESH_SERVER_STATUS: 'adf:mesh-server:status',
  MESH_SERVER_RESTART: 'adf:mesh-server:restart',
  MESH_SERVER_START: 'adf:mesh-server:start',
  MESH_SERVER_STOP: 'adf:mesh-server:stop',
  MESH_SERVER_LAN_IPS: 'adf:mesh-server:lan-ips',

  // mDNS LAN discovery
  MESH_DISCOVERED_RUNTIMES: 'adf:mesh:discovered-runtimes',
  MESH_PEER_SHARED_FILE: 'adf:mesh:peer-shared-file',
  MESH_PEER_AGENT_HEALTH: 'adf:mesh:peer-agent-health',
  MESH_FIREWALL_CHECK: 'adf:mesh:firewall-check',

  // Agent review (file open flow)
  FILE_CHECK_REVIEW: 'adf:file:check-review',
  FILE_REVIEW_ACCEPT: 'adf:file:review-accept',
  FILE_LIMITED_ACCESS_CHECK: 'adf:file:limited-access-check',
  FILE_LIMIT_ACCESS: 'adf:file:limit-access',
  FILE_CLAIM_CHECK: 'adf:file:claim-check',
  FILE_CLAIM: 'adf:file:claim',

  // Open file request (main -> renderer)
  OPEN_FILE_REQUEST: 'adf:open-file-request',
  OPEN_FILE_GET_PENDING: 'adf:open-file:get-pending',
  DIALOG_PICK_DIRECTORY: 'adf:dialog:pick-directory',

  // Application menu actions (main -> renderer)
  MENU_ACTION: 'adf:menu:action',

  // App lifecycle (main -> renderer)
  APP_SHUTTING_DOWN: 'adf:app:shutting-down',
  APP_GET_VERSION: 'adf:app:get-version',
  APP_GET_FULLSCREEN: 'adf:app:get-fullscreen',
  APP_SET_FULLSCREEN: 'adf:app:set-fullscreen',
  // Number on the Dock icon (macOS, Linux; no-op elsewhere). Mirrors the
  // bell's pending count; 0 clears it.
  APP_SET_BADGE_COUNT: 'adf:app:set-badge-count',
  APP_FULLSCREEN_CHANGED: 'adf:app:fullscreen-changed',

  // In-app updates (electron-updater). State is pushed main -> renderer;
  // download/install are user-initiated from the status bar badge.
  APP_UPDATE_STATE: 'adf:app:update-state',
  APP_UPDATE_GET_STATE: 'adf:app:update:get-state',
  APP_UPDATE_CHECK: 'adf:app:update:check',
  APP_UPDATE_DOWNLOAD: 'adf:app:update:download',
  APP_UPDATE_INSTALL: 'adf:app:update:install',

  // Linux spell-check dictionaries: owner-initiated download from Settings → Privacy.
  SPELLCHECK_DOWNLOAD: 'adf:app:spellcheck:download',

  // Rendered agent orbitals (PNG), cached under userData/orbitals.
  ORBITAL_CACHE_GET: 'adf:orbital:cache-get',
  ORBITAL_CACHE_PUT: 'adf:orbital:cache-put',

  // Agent overview card: header facts + Reach/Access/Autonomy/Experience.
  AGENT_VITALS: 'adf:agent:vitals',
  // Overview's lower sections: next wakes, 14-day activity, contents.
  AGENT_ACTIVITY: 'adf:agent:activity',

  // Emergency stop
  EMERGENCY_STOP: 'adf:emergency-stop',
  EMERGENCY_STOP_STATUS: 'adf:emergency-stop:status',

  // Identity drafts: a keypair minted before the agent exists, so the home
  // composer can show its DID. Only { draftId, did } crosses IPC.
  IDENTITY_DRAFT_MINT: 'adf:identity:draft-mint',
  IDENTITY_DRAFT_DISCARD: 'adf:identity:draft-discard',

  // Remote mode (W4-B, design §9.3): the daemon-side picker. Main asks the
  // renderer for a pick (push), the renderer lists the daemon's folders
  // through GET /fs/browse and answers with the chosen daemon path.
  REMOTE_PICKER_REQUEST: 'adf:remote:picker-request',
  REMOTE_PICKER_RESPOND: 'adf:remote:picker-respond',
  REMOTE_FS_BROWSE: 'adf:remote:fs-browse',
  REMOTE_FS_MKDIR: 'adf:remote:fs-mkdir',
  // Restart Studio after its daemon connection failed.
  BACKEND_RESTART_STUDIO: 'adf:backend:restart-studio',

  // Settings → Connections (studio-backend.json). GET never returns the
  // remote token; SET may carry a new one.
  BACKEND_SETTINGS_GET: 'adf:backend:settings-get',
  // Studio's own secret storage (secret-storage-policy.ts)
  STUDIO_SECRET_STORAGE_GET: 'adf:studio:secret-storage:get',
  STUDIO_OPEN_BROWSER: 'adf:studio:open-browser',
  STUDIO_SECRET_STORAGE_USE_KEYRING: 'adf:studio:secret-storage:use-keyring',
  BACKEND_SETTINGS_SET: 'adf:backend:settings-set',

  // Remote access (docs/design/remote-access.md §9.1).
  // Host side: Settings → Connections (Add → Share, Devices), local mode, proxied to
  // the daemon's /remote-access routes. Client side: Settings → Connections,
  // discovery and pairing in Studio main (backend/remote-access-ipc.ts).
  REMOTE_ACCESS_GET: 'adf:remote-access:get',
  REMOTE_ACCESS_SET: 'adf:remote-access:set',
  REMOTE_ACCESS_SHARE: 'adf:remote-access:share',
  REMOTE_ACCESS_SHARE_LEAVE: 'adf:remote-access:share-leave',
  REMOTE_ACCESS_DEVICE_ADD: 'adf:remote-access:device-add',
  REMOTE_ACCESS_DEVICE_REMOVE: 'adf:remote-access:device-remove',
  REMOTE_ACCESS_PAIRING_OPEN: 'adf:remote-access:pairing-open',
  REMOTE_ACCESS_PAIRING_CLOSE: 'adf:remote-access:pairing-close',
  REMOTE_ACCESS_TAILSCALE_SERVE: 'adf:remote-access:tailscale-serve',
  REMOTE_ACCESS_CHANGED: 'adf:remote-access:changed',
  REMOTE_DISCOVERY_START: 'adf:remote-discovery:start',
  REMOTE_DISCOVERY_STOP: 'adf:remote-discovery:stop',
  REMOTE_DISCOVERY_UPDATE: 'adf:remote-discovery:update',
  REMOTE_PAIR_START: 'adf:remote-pair:start',
  REMOTE_PAIR_SUBMIT_CODE: 'adf:remote-pair:submit-code',
  REMOTE_PAIR_CANCEL: 'adf:remote-pair:cancel',
  REMOTE_PAIR_STATE: 'adf:remote-pair:state',
  // Settings → Connections (docs/design/settings-scopes.md §5.4): the runtimes
  // this window can use, Add connection with a token, Remove
  // (backend/connections-ipc.ts).
  CONNECTION_LIST: 'adf:connection:list',
  CONNECTION_ADD: 'adf:connection:add',
  CONNECTION_REMOVE: 'adf:connection:remove',
  CONNECTION_CHANGED: 'adf:connection:changed',
  // A runtime of the set is the same computer under another id now (a rename, the remote slot cleared), or another
  // computer under the same id; pushed before the runtime set that follows it (multi-runtime.md §17).
  RUNTIMES_MOVED: 'adf:connection:runtimes-moved',
  // Settings → Networking's status card: network category, LAN and tailnet address, firewall (lan-reach.ts).
  NETWORK_STATUS_GET: 'adf:network:status',
  NETWORK_ALLOW: 'adf:network:allow',
  NETWORK_FORGET: 'adf:network:forget',
  NETWORK_NOTICES_GET: 'adf:network:notices',
  NETWORK_NOTICE_DISMISS: 'adf:network:notice-dismiss',
  NETWORK_NOTICES_CHANGED: 'adf:network:notices-changed',
  // Agent windows (docs/design/agent-windows.md): Open in new window. Daemon mode only.
  WINDOW_OPEN_AGENT: 'adf:window:open-agent',
  // The asking agent window: close it; it could not open its agent; open Settings in the main window; its unsaved text is kept.
  WINDOW_CLOSE: 'adf:window:close',
  WINDOW_OPEN_FAILED: 'adf:window:open-failed',
  WINDOW_OPEN_SETTINGS: 'adf:window:open-settings',
  WINDOW_STASH_DONE: 'adf:window:stash-done',
  // An agent window's queued messages, mirrored to main; the main window takes them when the agent window closes.
  WINDOW_QUEUE_SYNC: 'adf:window:queue-sync',
  WINDOW_QUEUE_GET: 'adf:window:queue-get',
  QUEUE_HANDOVER_TAKE: 'adf:window:queue-handover-take',
  QUEUE_HANDOVER_READY: 'adf:window:queue-handover-ready',
  // The agents open in agent windows (the sidebar's marker): read, and pushed to the main window on a change.
  WINDOW_LIST_AGENTS: 'adf:window:list-agents',
  WINDOW_AGENTS_CHANGED: 'adf:window:agents-changed',
  // Menu actions sent while the page was loading, taken once it listens (daemon mode).
  MENU_ACTION_TAKE_PENDING: 'adf:menu:take-pending',
  // Theme, typeface, scale or avatars changed in another window.
  APPEARANCE_CHANGED: 'adf:appearance:changed',

  // Recovery copies of unsaved text under a "changed elsewhere" notice (W3-F)
  RECOVERY_STASH: 'adf:recovery:stash',
  RECOVERY_LIST: 'adf:recovery:list',
  RECOVERY_ARCHIVE: 'adf:recovery:archive',
  RECOVERY_REVEAL: 'adf:recovery:reveal'
} as const

export type IpcChannel = (typeof IPC)[keyof typeof IPC]
