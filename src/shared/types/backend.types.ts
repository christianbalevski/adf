/**
 * Settings → Connections: how this Studio uses the ADF daemon on this
 * computer and the remote URL slot (docs/design/daemon-backend.md). Saved in
 * `studio-backend.json` in Studio's userData.
 *
 * The remote token never crosses IPC towards the renderer: the view carries
 * only whether one is saved.
 */

/**
 * The `mode` values `studio-backend.json` may hold. Studio writes only
 * `local`, the ADF daemon on this computer. An older Studio wrote the others,
 * and the first launch of this version rewrites them: `embedded` (agents ran
 * inside Studio; first-launch.ts) and `remote` (one remote daemon;
 * runtime-migration.ts keeps it as a saved connection).
 */
export type StudioBackendMode = 'embedded' | 'local' | 'remote'

export interface BackendSettingsView {
  active: {
    /**
     * What this launch could not do as configured, token-free: fields of
     * studio-backend.json were ignored, or the migration of a `mode: remote`
     * file could not be saved; nothing set here is kept for the next launch
     * (an unusable studio-backend.json); this is a browser session.
     */
    notices: string[]
  }
  /** Why the saved remote URL is not used (an unconfirmed plain-http address), or null. */
  remoteUrlProblem: string | null
  /** What `studio-backend.json` holds now. */
  configured: {
    keepDaemonRunning: boolean
    remoteUrl: string | null
    /** True when an encrypted remote token is saved. The token itself is never returned. */
    remoteTokenSaved: boolean
    /** The user confirmed sending the token over plain HTTP to `remoteUrl`. */
    allowInsecureHttp: boolean
    /** The saved token came from pairing with this computer (remote-access.md §9.3); null for a pasted one. */
    remotePaired?: { fingerprint: string; name: string; label: string } | null
  }
  /** This computer's daemon. */
  daemon?: BackendDaemonStatus | null
  /** The launch that moved this install from agents inside Studio to the ADF daemon; null when none did. */
  defaultSwitch?: BackendDefaultSwitch | null
  /** OS keychain encryption (safeStorage) works; a token cannot be saved without it. */
  encryptionAvailable: boolean
  /** Why encryption is unavailable, when main knows (e.g. Linux without a keyring). */
  encryptionUnavailableReason: string | null
}

/**
 * The launch that moved an install whose agents ran inside Studio to the ADF
 * daemon: what its handover did. Recorded in `studio-default-switch.json`.
 */
export interface BackendDefaultSwitch {
  /** ISO time of that launch. */
  at: string
  /** Studio's version at that launch. */
  version: string
  /** What the handover moved or wrote (item labels). */
  moved: string[]
  /** What it did not do, one sentence each. */
  notDone: string[]
}

/** Settings → Connections's daemon line (MODE-02): what Studio is connected to. */
export interface BackendDaemonStatus {
  connection: 'connecting' | 'connected' | 'disconnected' | 'failed'
  /** While connecting: "Waiting for the ADF daemon (pid N)…" and the like. */
  progress: string | null
  /** Failed or disconnected: the reason. */
  message: string | null
  url: string | null
  pid: number | null
  version: string | null
  startedBy: 'studio' | 'cli' | 'service' | null
  /** Studio started this daemon run, or attached to a running one. */
  how: 'attached' | 'spawned' | null
  /** The daemon's local proof (stored-value reveal, owner import); null when unknown (remote, older daemon). */
  localProof: { available: boolean; problem: string | null } | null
  /** K12: whether the owner trusts the daemon's key (adf identity trust-daemon); null when unknown or not reported. */
  trust: { state: 'trusted' | 'not-trusted' | 'not-applicable'; label: string | null; message: string } | null
  /** The daemon could not read this machine's OS keychain at start and runs on its passphrase file: why; null when not (or unknown). */
  keychainProblem: string | null
  logFile: string | null
}

export interface BackendSettingsPatch {
  keepDaemonRunning?: boolean
  /** `null` or `''` clears the remote URL and the token saved for it. */
  remoteUrl?: string | null
  /** A new token. Encrypted in main before it is written; never echoed back. */
  remoteToken?: string
  clearRemoteToken?: boolean
  allowInsecureHttp?: boolean
  /**
   * The origin the user confirmed plain HTTP for. `allowInsecureHttp: true`
   * counts for a new address only when this names that address's origin.
   */
  insecureHttpOrigin?: string
  /** Main only: the user confirmed plain HTTP to this origin for a saved connection. */
  trustInsecureOrigin?: string
}

export type BackendSettingsErrorCode =
  | 'invalid_url'
  | 'insecure_url_unconfirmed'
  | 'token_without_url'
  | 'invalid_token'
  | 'encryption_unavailable'
  | 'invalid_patch'
  | 'file_unreadable'
  | 'write_failed'
  | 'remote_not_configured'

export type BackendSettingsSaveResult =
  | { ok: true; view: BackendSettingsView; notices: string[] }
  | { ok: false; code: BackendSettingsErrorCode; error: string }

// --- Remote mode (design §9, tracker W4-B) ---------------------------------

/** What the daemon-side picker picks (§9.3): an agent file, a folder, or a folder plus a new file name. */
export type RemotePickKind = 'open-adf' | 'folder' | 'save-adf'

/** Main asks the renderer for a daemon-side pick. Paths are on the daemon's machine. */
export interface RemotePickRequest {
  requestId: string
  kind: RemotePickKind
  title: string
  /** The daemon's host, as the picker names it. */
  host: string
  /** save-adf: the proposed file name, without `.adf`. */
  defaultName?: string
  /** `import`: only folders the daemon imports into (tracked folders and the agents folder). */
  within?: 'import'
}

export type RemotePickAnswer =
  | { path: string }
  | { directory: string; name: string; replace?: boolean }

/** GET /fs/browse (W1-E): folders and `.adf` files only, inside the daemon's browse roots. */
export interface RemoteBrowseListing {
  path: string | null
  parent: string | null
  roots: Array<{ path: string; kind: 'home' | 'tracked' | 'agents' | 'configured' }>
  entries: Array<{ name: string; path: string; kind: 'directory' | 'adf'; size?: number; mtimeMs?: number }>
  truncated: boolean
}

export type RemoteBrowseResult = RemoteBrowseListing | { error: string; code?: string }

/** POST /fs/folders through REMOTE_FS_MKDIR. */
export type RemoteMkdirResult = { path: string } | { error: string; code?: string }
