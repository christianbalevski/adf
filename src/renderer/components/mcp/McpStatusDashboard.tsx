import { needsApprovalLabel } from '../../../shared/utils/approval-text'
import { useState, useEffect, useCallback, useRef } from 'react'
import type { McpServerState, McpInstallProgress } from '../../../shared/types/adf-v02.types'
import type { McpServerRegistration, McpServerStatusEvent } from '../../../shared/types/ipc.types'
import { findEntryIn } from '../../../shared/constants/mcp-registry'
import { useMcpRegistryStore } from '../../stores/mcp-registry.store'
import { BrandIcon } from './BrandIcon'
import { isRegistrationAgentVisible, ownerClientFile, sameExecutableIdentity } from '../../../shared/utils/mcp-config'
import { McpAddServerModal, HOST_BOUNDARY_TEXT, authNeedsSignIn, hasEmptyRequiredKeys, registryEntryFor, isOAuthEntry, oauthNeedsSignIn } from './McpAddServerModal'
import { builtInManagedServer, installManagedMcpPackage } from './runtime-mcp-servers'
import { ComputeNeededSheet } from './ComputeNeededSheet'
import { Tooltip } from '../common/Tooltip'
import { allowHostTip, registrationPlacement } from '../../../shared/utils/mcp-host-placement'
import { useSettingsApi } from '../settings/settings-runtime'

export const STATUS_COLORS: Record<string, string> = {
  connected: 'bg-green-500',
  connecting: 'bg-yellow-500 animate-pulse',
  error: 'bg-red-500',
  stopped: 'bg-neutral-400',
  installing: 'bg-blue-500 animate-pulse',
  needs_sign_in: 'bg-amber-500',
  needs_compute: 'bg-amber-500',
  needs_approval: 'bg-amber-500'
}

export const STATUS_LABELS: Record<string, string> = {
  connected: 'Connected',
  connecting: 'Connecting...',
  error: 'Error',
  stopped: 'Idle',
  installing: 'Installing...',
  needs_sign_in: 'Sign in needed',
  needs_compute: 'Compute unavailable',
  needs_approval: 'Waiting for approval'
}

/**
 * A row's status. A server signed out of its own auth command may run and
 * list tools that all fail: it needs a sign-in, whatever its process does.
 */
export function serverRowStatus(
  reg: Pick<McpServerRegistration, 'auth'>,
  processStatus: string | undefined,
  installing: boolean,
  signedIn: boolean | undefined,
): string {
  if (installing) return 'installing'
  return authNeedsSignIn(reg, signedIn) ? 'needs_sign_in' : (processStatus ?? 'stopped')
}

/**
 * A status answer: asked by URL, as given; by name, only when main marks it
 * byName (a daemon before it answers false for every name): otherwise unknown.
 */
export function signedInAnswer(byUrl: boolean, r: { signedIn?: boolean; byName?: true } | undefined): boolean | undefined {
  return byUrl || r?.byName ? r?.signedIn : undefined
}

interface McpStatusDashboardProps {
  mcpServers: McpServerRegistration[]
  onServersChanged: (servers: McpServerRegistration[]) => void
  /** Write pending Settings edits; false means by-name status would read stale settings. */
  flushSave: () => Promise<boolean>
  /** Settings → Compute master toggle; used to surface host-location conflicts inline. */
  hostAccessEnabled?: boolean
  /** Invoked from the conflict note so the user can enable host access without tab-hopping. */
  onEnableHostAccess?: () => Promise<void>
  /** settings.compute.hostApproved and its recorded sources: with hostAccessEnabled, where a host choice really runs. */
  hostApproved?: string[]
  hostApprovedSources?: Record<string, string>
  /** Allow on a host registration that does not run on the host yet (asks first). */
  onAllowHost?: (reg: McpServerRegistration) => Promise<void>
  /** settings.compute.mcpOnHost: every MCP server that didn't choose the container runs on this computer. */
  mcpOnHost?: boolean
  /** Turn on host access / mcpOnHost without asking again (the compute sheet already asked). Resolve false when not saved. */
  onEnableHostAccessNow?: () => Promise<boolean>
  onAcceptMcpOnHost?: () => Promise<boolean>
}

export function McpStatusDashboard({ mcpServers, onServersChanged, flushSave, hostAccessEnabled, onEnableHostAccess, hostApproved, hostApprovedSources, onAllowHost, mcpOnHost, onEnableHostAccessNow, onAcceptMcpOnHost }: McpStatusDashboardProps) {
  // The runtime the Settings picker shows (multi-runtime.md §6.3); api outside Settings.
  const api = useSettingsApi()
  // Ref to always access latest mcpServers inside async callbacks (avoids stale closures)
  const mcpServersRef = useRef(mcpServers)
  mcpServersRef.current = mcpServers

  const [serverStates, setServerStates] = useState<McpServerState[]>([])
  // Dynamic registry: bundled snapshot until the remote-first fetch lands.
  const registryEntries = useMcpRegistryStore((s) => s.entries)
  const bundledServers = useMcpRegistryStore((s) => s.bundledServers)
  const refreshRegistry = useMcpRegistryStore((s) => s.refresh)
  const [installing, setInstalling] = useState<Set<string>>(new Set())
  const [installErrors, setInstallErrors] = useState<Record<string, string>>({})
  /** Add/Configure modal state: open + registration id being edited (null = add). */
  const [modalOpen, setModalOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  /** A Connect or Reconnect that failed because Podman isn't set up: the compute sheet for it. */
  const [computeSheet, setComputeSheet] = useState<{ name: string; pinnedToContainer?: boolean; retry: () => void; runOnHost: () => Promise<boolean> } | null>(null)
  /** Reconnect results per server id */
  const [reconnectResults, setReconnectResults] = useState<Record<string, { loading: boolean; count?: number; error?: string }>>({})
  /**
   * OAuth sign-in state per server id (main-side truth = whether a valid token
   * is stored). Missing key = unknown (status call failed or not an oauth row)
   * → render nothing rather than a wrong state.
   */
  const [oauthSignedIn, setOauthSignedIn] = useState<Record<string, boolean>>({})
  /** Whether an OAuth row's client is stored, per server id (missing = unknown). */
  const [oauthHasClient, setOauthHasClient] = useState<Record<string, boolean>>({})
  /**
   * Monotonic generation for OAuth-status refreshes. Each refreshOAuthStatus
   * call claims the next number; only answers whose generation is still
   * current when they resolve may merge. This keeps a stale in-flight
   * read (e.g. one that observed signedIn:true just before a Sign out) from
   * resolving late and overwriting the fresh post-signout false.
   */
  const oauthRefreshGen = useRef(0)

  /** Whether a row is an http OAuth row (registration flag or registry entry), asked by URL. */
  const httpOAuthRow = useCallback((reg: McpServerRegistration) => {
    const entry = reg.url ? findEntryIn(registryEntries, { url: reg.url }) : undefined
    return reg.type === 'http' && !!reg.url && isOAuthEntry(reg, entry)
  }, [registryEntries])

  // Fetch sign-in status for every row that signs in (keyed by id): an OAuth
  // http row by its URL at once, any other by name once pending edits are
  // saved (main reads saved settings). Resilient: a failed or unknown status
  // call leaves the id unknown (no chip), never a wrong one.
  const refreshOAuthStatus = useCallback(async () => {
    const gen = ++oauthRefreshGen.current
    const rows = mcpServersRef.current.filter((s) => httpOAuthRow(s) || !!s.auth)
    const flushed = rows.some((s) => !httpOAuthRow(s)) ? flushSave().catch(() => false) : undefined
    await Promise.all(rows.map(async (s) => {
      const byUrl = httpOAuthRow(s)
      const saved = byUrl || await flushed
      let signedIn: boolean | undefined
      let hasClient: boolean | undefined
      try {
        const answer = saved ? await api?.mcpOAuthStatus(byUrl ? { name: s.name, url: s.url! } : { name: s.name }) : undefined
        signedIn = saved ? signedInAnswer(byUrl, answer) : undefined
        hasClient = byUrl ? answer?.hasClient : undefined
      } catch { /* unknown */ }
      // Each answer is applied as it lands, unless a newer refresh (e.g. the one
      // handleOAuthSignOut fires after invalidating the token) superseded it.
      if (gen !== oauthRefreshGen.current) return
      setOauthSignedIn((prev) => {
        const next = { ...prev }
        if (signedIn === undefined) delete next[s.id]
        else next[s.id] = signedIn
        return next
      })
      setOauthHasClient((prev) => {
        const next = { ...prev }
        if (hasClient === undefined) delete next[s.id]
        else next[s.id] = hasClient
        return next
      })
    }))
  }, [httpOAuthRow, flushSave])

  // Placement is saved independently of the registration list. Read status
  // after that write settles, including a refusal that rolls placement back.
  const afterComputeChange = async <T,>(change: () => Promise<T>): Promise<T> => {
    const result = await change()
    void refreshOAuthStatus()
    return result
  }

  /** Sign out of an OAuth server (clears the stored token), then refresh state. */
  const handleOAuthSignOut = async (reg: McpServerRegistration) => {
    if (!reg.url) return
    try {
      await api?.mcpOAuthSignOut({ name: reg.name })
    } catch {
      // Low-stakes: re-sign-in is one click. Surface nothing on failure.
    }
    await refreshOAuthStatus()
  }

  // Fetch server status on mount
  const refreshStatus = useCallback(async () => {
    const result = await api?.getMcpServerStatus()
    if (result?.servers) {
      setServerStates(result.servers)
    }
  }, [])

  useEffect(() => {
    refreshStatus()
  }, [refreshStatus])

  // OAuth sign-in state follows the server list and the resolved registry.
  useEffect(() => {
    void refreshOAuthStatus()
  }, [refreshOAuthStatus, mcpServers])

  // Pull the live registry (remote-first with cached/bundled fallback) when
  // the MCP settings surface opens — quick-add cards and entry lookups follow.
  useEffect(() => {
    void refreshRegistry(api)
  }, [refreshRegistry, api])

  // Listen for status change events
  useEffect(() => {
    const unsub = api?.onMcpServerStatusChanged((event: McpServerStatusEvent) => {
      setServerStates((prev) => {
        const idx = prev.findIndex((s) => s.name === event.name)
        if (idx >= 0) {
          const updated = [...prev]
          updated[idx] = { ...updated[idx], status: event.status, error: event.error, hostDenied: event.hostDenied, toolCount: event.toolCount ?? updated[idx].toolCount }
          return updated
        }
        return [...prev, { name: event.name, status: event.status, error: event.error, hostDenied: event.hostDenied, restartCount: 0, toolCount: event.toolCount ?? 0, logs: [] }]
      })
    })
    return () => { unsub?.() }
  }, [])

  // Listen for install progress events
  useEffect(() => {
    const unsub = api?.onMcpInstallProgress((event: McpInstallProgress) => {
      if (event.status === 'installed') {
        setInstalling((prev) => {
          const next = new Set(prev)
          next.delete(event.package)
          return next
        })
        setInstallErrors((prev) => {
          const next = { ...prev }
          delete next[event.package]
          return next
        })
      } else if (event.status === 'error') {
        setInstalling((prev) => {
          const next = new Set(prev)
          next.delete(event.package)
          return next
        })
        setInstallErrors((prev) => ({ ...prev, [event.package]: event.error ?? 'Unknown error' }))
      }
    })
    return () => { unsub?.() }
  }, [])

  const handleRemove = async (id: string) => {
    const server = mcpServers.find((s) => s.id === id)
    if (!window.confirm(`Remove ${server?.name ?? 'this server'}?${server?.managed ? ' Its installed package is uninstalled.' : ''}`)) return

    // Uninstall the managed package before removing the config entry
    if (server?.managed) {
      const isPython = server.type === 'uvx' || server.type === 'pip'
      const pkg = isPython ? server.pypiPackage : server.npmPackage
      if (pkg) {
        try {
          if (isPython) {
            await api?.uninstallPythonMcpPackage({ package: pkg })
          } else {
            await api?.uninstallMcpPackage({ package: pkg })
          }
        } catch (err) {
          console.warn(`[McpStatusDashboard] Uninstall failed for ${pkg}:`, err)
        }
      }
    }

    // Its sign-in goes with it: a server added later under this name starts signed out.
    if (server) { try { await api?.mcpOAuthSignOut({ name: server.name }) } catch { /* best effort */ } }
    onServersChanged(mcpServersRef.current.filter((s) => s.id !== id))
  }

  /** Save from the Add/Configure modal: replace when editing, append when new. */
  const handleModalSave = async (reg: McpServerRegistration) => {
    const current = mcpServersRef.current
    const exists = current.some((s) => s.id === reg.id)
    const builtIn = exists ? undefined : builtInManagedServer(reg, bundledServers, hostAccessEnabled, mcpOnHost)
    if (builtIn) {
      // Nothing to download: the bundled version is the installed one.
      onServersChanged([...current, { ...reg, version: builtIn.version }])
      return
    }
    onServersChanged(exists ? current.map((s) => (s.id === reg.id ? reg : s)) : [...current, reg])

    // New managed npm/pypi servers: download the package in the background
    // (parity with the old quick-install flow; progress events update the row).
    if (!exists && reg.managed) {
      const pkg = reg.type === 'uvx' || reg.type === 'pip' ? reg.pypiPackage : reg.npmPackage
      if (pkg) setInstalling((prev) => new Set(prev).add(pkg))
      const version = await installManagedMcpPackage(api, reg)
      if (version) {
        // Identity guard: the install ran for `reg` — don't stamp its
        // version onto a registration edited+saved while it downloaded.
        onServersChanged(mcpServersRef.current.map((s) =>
          s.id === reg.id && sameExecutableIdentity(s, reg) ? { ...s, version } : s
        ))
      }
    }
  }

  /**
   * Reconnect / Re-authorize: re-run the real connect pipeline for a saved
   * registration (auth preflight included when declared), then restart the
   * live server so agents pick the refreshed state up.
   */
  const handleReconnect = async (reg: McpServerRegistration) => {
    setReconnectResults((prev) => ({ ...prev, [reg.id]: { loading: true } }))
    try {
      const result = await api?.testMcpRegistration({ registration: reg })
      if (!result?.success && (result?.authRan || result?.oauthRan)) void refreshOAuthStatus()
      if (result?.success) {
        setReconnectResults((prev) => ({ ...prev, [reg.id]: { loading: false, count: result.tools.length } }))
        // Identity guard: the test ran against `reg` as captured at click
        // time — a stamp must never vouch for a registration whose executable
        // identity was edited+saved while the reconnect was in flight.
        onServersChanged(mcpServersRef.current.map((s) => (s.id === reg.id && sameExecutableIdentity(s, reg)
          ? { ...s, lastVerifiedAt: Date.now(), ...(result.serverVersion ? { version: result.serverVersion } : {}) }
          : s)))
        const state = serverStates.find((s) => s.name === reg.name)
        if (state && state.status !== 'stopped') {
          await api?.restartMcpServer({ name: reg.name })
          await refreshStatus()
        }
        // A reconnect can complete an interactive sign-in — refresh oauth state.
        void refreshOAuthStatus()
      } else {
        setReconnectResults((prev) => ({ ...prev, [reg.id]: { loading: false, error: result?.error ?? 'Failed' } }))
        if (result?.computeUnavailable) {
          let next = reg
          setComputeSheet({
            name: reg.name,
            pinnedToContainer: reg.runLocation === 'shared',
            retry: () => void handleReconnect(next),
            runOnHost: async () => {
              // The registration as it is now (a stamp may have landed), set to host. A host
              // registration is approved for its package by SettingsPage (reconcileHostApprovedRegistrations).
              const latest = mcpServersRef.current.find((s) => s.id === reg.id) ?? reg
              next = { ...latest, runLocation: 'host' as const }
              onServersChanged(mcpServersRef.current.map((s) => (s.id === reg.id ? next : s)))
              return hostAccessEnabled || !onEnableHostAccessNow ? true : afterComputeChange(onEnableHostAccessNow)
            },
          })
        }
      }
    } catch (err) {
      setReconnectResults((prev) => ({ ...prev, [reg.id]: { loading: false, error: String(err) } }))
    }
  }

  // Merge registered servers with live status
  const serverList = mcpServers.map((reg) => {
    const state = serverStates.find((s) => s.name === reg.name)
    return { reg, state }
  })

  const editingServer = editingId ? mcpServers.find((s) => s.id === editingId) ?? null : null

  return (
    <div className="space-y-3">
      {/* Header */}
      <div className="flex items-center justify-between">
        <label className="block text-sm font-medium text-neutral-700 dark:text-neutral-300">
          MCP Servers
        </label>
        <button
          onClick={() => { setEditingId(null); setModalOpen(true) }}
          className="px-2.5 py-1 text-xs font-medium rounded-md bg-[var(--adf-ui-accent)] text-[var(--adf-ui-on-accent)] hover:bg-[var(--adf-ui-accent-hover)]"
        >
          + Add MCP Server
        </button>
      </div>

      {/* Add / Configure modal */}
      <McpAddServerModal
        open={modalOpen}
        onClose={() => { setModalOpen(false); setEditingId(null) }}
        editing={editingServer}
        existingServers={mcpServers}
        hostAccessEnabled={hostAccessEnabled}
        onEnableHostAccess={onEnableHostAccess ? () => { void afterComputeChange(onEnableHostAccess) } : undefined}
        onSave={handleModalSave}
        onRemove={handleRemove}
        onOAuthChanged={refreshOAuthStatus}
        signedIn={editingServer ? oauthSignedIn[editingServer.id] : undefined}
        hasClient={editingServer ? oauthHasClient[editingServer.id] : undefined}
        onComputeNeeded={(name, actions) => setComputeSheet({ name, pinnedToContainer: actions.pinnedToContainer, retry: actions.retry, runOnHost: actions.runOnHost })}
        onEnableHostAccessNow={onEnableHostAccessNow ? () => afterComputeChange(onEnableHostAccessNow) : undefined}
        mcpOnHost={mcpOnHost}
      />

      <ComputeNeededSheet
        open={!!computeSheet}
        servers={computeSheet ? [computeSheet.name] : []}
        api={api}
        onClose={() => setComputeSheet(null)}
        onResolved={() => {
          const sheet = computeSheet
          setComputeSheet(null)
          sheet?.retry()
        }}
        runOnHost={computeSheet?.runOnHost}
        // Offered only when it would move this server: not already on, and not pinned to the container.
        acceptMcpOnHost={(mcpOnHost && hostAccessEnabled) || computeSheet?.pinnedToContainer ? undefined : onAcceptMcpOnHost ? () => afterComputeChange(onAcceptMcpOnHost) : undefined}
      />

      {/* Server list */}
      {serverList.length === 0 ? (
        <p className="rounded-[var(--adf-ui-container-radius)] bg-[var(--adf-ui-surface)] px-4 py-6 text-center text-xs text-[var(--adf-ui-text-muted)] shadow-subtle">
          No MCP servers configured. Use “Add MCP Server” to pick a known server or configure your own.
        </p>
      ) : (
        <div className="space-y-3">
          {serverList.map(({ reg, state }) => {
            const regPkg = reg.npmPackage ?? reg.pypiPackage ?? ''
            const isInstalling = installing.has(regPkg)
            const installError = installErrors[regPkg]
            const signedIn = oauthSignedIn[reg.id] // boolean | undefined (unknown)
            const status = serverRowStatus(reg, state?.status, isInstalling, signedIn)
            // Resolve across all three identity fields (mirrors the modal) so
            // pypi/uvx and remote HTTP rows get their brand icon and the
            // "Needs keys" chip, not just npm rows.
            const registryEntry = registryEntryFor(reg, registryEntries)
            // OAuth servers need a sign-in, not env keys — the helper returns
            // false for them, so the "Needs keys" chip never fires.
            const needsKeys = hasEmptyRequiredKeys(reg, registryEntry)
            const reconnect = reconnectResults[reg.id]
            const isHttp = reg.type === 'http'
            const isOAuthRow = isOAuthEntry(reg, registryEntry)

            return (
              // One flat block per server on the canvas (no card, no border).
              <div key={reg.id} className="overflow-hidden rounded-[var(--adf-ui-container-radius)] bg-[var(--adf-ui-surface)] shadow-subtle">
                <div
                  onClick={() => { setEditingId(reg.id); setModalOpen(true) }}
                  className="flex cursor-pointer items-center justify-between px-4 py-3 transition-colors hover:bg-[var(--adf-ui-surface-hover)]"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {/* Status indicator */}
                    <span className={`w-2 h-2 rounded-full shrink-0 ${STATUS_COLORS[status] ?? 'bg-neutral-400'}`} />
                    <BrandIcon iconKey={registryEntry?.iconKey} category={registryEntry?.category ?? (isHttp ? 'web' : 'tools')} size={22} />
                    <span className="text-sm font-medium text-neutral-700 dark:text-neutral-200 truncate">
                      {reg.name || '(unnamed)'}
                    </span>
                    <span className="text-[10px] text-[var(--adf-ui-text-subtle)]">
                      {status === 'needs_approval' ? needsApprovalLabel(state?.error) : STATUS_LABELS[status] ?? status}{status !== 'needs_sign_in' && state?.toolCount ? ` · ${state.toolCount} tools` : ''}
                    </span>
                    {/* Chip slot 1: placement */}
                    {isHttp ? (
                      <span className="text-[9px] px-1 py-0.5 bg-neutral-100 dark:bg-neutral-700 text-neutral-500 dark:text-neutral-400 rounded font-medium">
                        Remote
                      </span>
                    ) : (
                      (() => {
                        // One Runs on value: the registration's choice AND the runtime's approval.
                        const placement = registrationPlacement(reg, { hostAccessEnabled: hostAccessEnabled === true, hostApproved: hostApproved ?? [], hostApprovedSources, mcpOnHost })
                        return (
                          <>
                            <Tooltip tip={placement.runsOnHost ? HOST_BOUNDARY_TEXT : placement.gap ? 'Chosen: host. Runs isolated in the shared compute container until the host is allowed.' : 'Runs isolated in the shared compute container (requires Podman).'}>
                              <span className={`text-[11px] px-1 py-0.5 rounded font-medium ${
                                placement.runsOnHost
                                  ? 'bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-400'
                                  : 'bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400'
                              }`}>
                                {placement.runsOnHost ? 'Host' : 'Container'}
                              </span>
                            </Tooltip>
                            {placement.gap && onAllowHost && (
                              <Tooltip tip={allowHostTip(placement.gap)}>
                                <button
                                  type="button"
                                  onClick={(e) => { e.stopPropagation(); void afterComputeChange(() => onAllowHost(reg)) }}
                                  className="rounded px-1 py-0.5 text-[11px] font-medium text-amber-700 hover:bg-amber-100 dark:text-amber-400 dark:hover:bg-amber-900/30"
                                >
                                  Allow
                                </button>
                              </Tooltip>
                            )}
                          </>
                        )
                      })()
                    )}
                    {/* Chip slot 2: exposure */}
                    {isRegistrationAgentVisible(reg) && (
                      <Tooltip tip="Available to agents — any agent may attach and use this server.">
                        <span className="text-[9px] px-1 py-0.5 bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-400 rounded font-medium">
                          Agents
                        </span>
                      </Tooltip>
                    )}
                    {/* Chip slot 3: health. An OAuth row signed in via browser
                        shows "Signed in"; an OAuth row still needing a sign-in
                        (and NOT configured with a pasted token) shows "Sign in
                        needed". A dual-mode row running on a pasted token, or
                        any non-OAuth row, falls through to the keys/verified
                        logic below; unknown status shows nothing. */}
                    {isOAuthRow && signedIn === true ? (
                      <Tooltip tip={`Signed in via browser OAuth. Use Sign out to clear the stored token${ownerClientFile(reg) ? ' and OAuth client file' : ''}.`}>
                        <span className="text-[9px] px-1 py-0.5 bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-400 rounded font-medium">
                          Signed in
                        </span>
                      </Tooltip>
                    ) : oauthNeedsSignIn(reg, registryEntry, signedIn) ? (
                      <Tooltip tip="This server needs a browser sign-in — open it and click “Sign in & Connect”.">
                        <span className="text-[9px] px-1 py-0.5 bg-amber-100 dark:bg-amber-900/40 text-amber-600 dark:text-amber-400 rounded font-medium">
                          Sign in needed
                        </span>
                      </Tooltip>
                    ) : needsKeys ? (
                      <span className="text-[9px] px-1 py-0.5 bg-amber-100 dark:bg-amber-900/40 text-amber-600 dark:text-amber-400 rounded font-medium">
                        Needs keys
                      </span>
                    ) : !reg.lastVerifiedAt ? (
                      <Tooltip tip="This server has not completed a successful Connect yet — open it and use Connect to verify.">
                        <span className="text-[9px] px-1 py-0.5 bg-neutral-100 dark:bg-neutral-700 text-[var(--adf-ui-text-subtle-on-fill)] rounded">
                          Not verified
                        </span>
                      </Tooltip>
                    ) : null}
                  </div>
                  <div className="flex items-center shrink-0">
                    {isOAuthRow && signedIn === true && (
                      <Tooltip tip={`Sign out. Clears the stored token${ownerClientFile(reg) ? ' and OAuth client file' : ''}.`}>
                        <button
                          onClick={(e) => { e.stopPropagation(); handleOAuthSignOut(reg) }}
                          className="p-1 text-[var(--adf-ui-text-subtle)] hover:text-neutral-600 dark:hover:text-neutral-200"
                          aria-label="Sign out"
                        >
                          <svg
                            width="14" height="14" viewBox="0 0 24 24" fill="none"
                            stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
                          >
                            <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                            <polyline points="16 17 21 12 16 7" />
                            <line x1="21" y1="12" x2="9" y2="12" />
                          </svg>
                        </button>
                      </Tooltip>
                    )}
                    <Tooltip tip={reg.auth ? 'Re-authorize' : 'Reconnect'}>
                      <button
                        onClick={(e) => { e.stopPropagation(); handleReconnect(reg) }}
                        disabled={reconnect?.loading || !reg.name}
                        className="p-1 text-[var(--adf-ui-text-subtle)] hover:text-neutral-600 dark:hover:text-neutral-200 disabled:opacity-40"
                      >
                        <svg
                          width="14" height="14" viewBox="0 0 24 24" fill="none"
                          stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
                          className={reconnect?.loading ? 'animate-spin' : undefined}
                        >
                          <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                          <polyline points="21 3 21 9 15 9" />
                        </svg>
                      </button>
                    </Tooltip>
                  </div>
                </div>

                {/* Reconnect result */}
                {reconnect && !reconnect.loading && (
                  <div className="px-4 pb-2">
                    <span className={`text-[10px] ${reconnect.error ? 'text-red-500' : 'text-green-600 dark:text-green-400'}`}>
                      {reconnect.error ? reconnect.error : `${reconnect.count} tools discovered`}
                    </span>
                  </div>
                )}

                {/* Error display */}
                {state?.hostDenied && !state.error?.includes(state.hostDenied) && (
                  <p className="px-4 pb-3 text-[10px] text-amber-700 dark:text-amber-400 break-words">Not on the host: {state.hostDenied}</p>
                )}
                {(state?.error || installError) && !reconnect && (
                  <div className="px-4 pb-3">
                    <p className="text-[10px] text-red-500">{state?.status === 'needs_approval' ? 'The open agent may not use this server. Allow it under Agents that use these servers.' : state?.error || installError}</p>
                  </div>
                )}

              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
