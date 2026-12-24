import type { IpcMainInvokeEvent } from 'electron'
import type { AgentStatus, AgentSummary, DaemonClient } from '../../../shared/daemon-client'
import { DaemonError } from '../../../shared/daemon-client'
import type { MappedChannel } from '../channel-map'
import type { ApprovalsUi } from './approvals-ui'
import type { DaemonConnection } from './connection'
import type { EventBridge } from './event-bridge'
import type { SharedMnemonicStore } from '../../services/owner-secret-store'
import type { DaemonModeSession } from './session'
import type { ClientSettingsStore } from './settings'
import type { InstallProgressRelay } from './mcp/install-progress'
import type { RemoteServices } from './remote/services'

/**
 * What every daemon-mode handler gets. Handlers hold no state of their own:
 * client state is in `session` (D3), settings in `clientSettings` and the
 * daemon (§4.2), everything else in the daemon. Each window has its own
 * context (agent-windows.md): `session`, `bridge` and `ready` are the
 * calling window's; the rest is shared.
 */
export interface DaemonModeContext {
  mode: 'local' | 'remote'
  connection: DaemonConnection
  session: DaemonModeSession
  bridge: EventBridge
  clientSettings: ClientSettingsStore
  approvals: ApprovalsUi
  /** Install progress pushes the client stream cannot deliver (W3-C, mcp/install-progress.ts). */
  installs: InstallProgressRelay
  /** The client once connected and the session started; rejects when there is no daemon. */
  ready(): Promise<DaemonClient>
  /** The running agent at `filePath` (GET /files/agent), or null. */
  runningAgentAt(filePath: string): Promise<string | null>
  /** A raw (non-JSON) request to the daemon: the token is added for its origin only. */
  raw(path: string, query?: Record<string, string | number | undefined>): Promise<Response>
  /** The owner-phrase entry Studio and the daemon share in the OS keychain (§5.4), or null when no keychain is usable. */
  sharedMnemonic(): SharedMnemonicStore | null
  /** Local mode: the phrase of `ownerDid` that Studio's settings file still holds (studio-owner-phrase.ts), or null. */
  studioOwnerPhrase?(ownerDid: string): Promise<string | null>
  /** Records a recent file (menu Open Recent + OS list), in the client settings. */
  recordRecentFile(filePath: string): void
  /** A runtime other than the primary: its Open Recent entry for a file that moved follows it (runtimeRecentFiles). Absent: `recentFiles` is re-keyed. */
  renameRecentFile?(oldPath: string, newPath: string): void
  hooks: {
    showMainWindow?: () => Electron.BrowserWindow | null
    openFile?: (filePath: string) => void
    mainWindow?: () => Electron.BrowserWindow | null
    /** A non-Electron host forwards appearance changes to its sibling views. */
    appearanceChanged?: (changed: Record<string, unknown>) => void
  }
  /**
   * Local mode, after an owner import in the daemon (§5.3.1): rewrite the
   * `studio-runtime:<scope>` entry with a delegation the new owner signs
   * (handover.ts syncStudioRuntimeEntry). Returns a line for the log.
   */
  afterOwnerImport?: (phrase: string) => Promise<string>
  /** Remote mode's picker, OAuth relay and upload (remote/, W4-B); null or absent in local mode. */
  remote?: RemoteServices | null
  /**
   * The runtime this context serves (docs/design/multi-runtime.md §3.2):
   * `primary` is the runtime the saved mode selects, whose traffic is
   * untagged. Absent in tests that build a context by hand: the primary.
   */
  runtime?: { id: string; primary: boolean }
  log: Pick<Console, 'log' | 'warn' | 'error'>
}

export type DaemonInvokeHandler = (ctx: DaemonModeContext, event: IpcMainInvokeEvent, ...args: any[]) => unknown

export type DaemonHandlerTable = Partial<Record<MappedChannel, DaemonInvokeHandler>>

/** A `send` channel's handler (renderer `ipcRenderer.send`): no answer. */
export type DaemonSendHandler = (ctx: DaemonModeContext, event: Electron.IpcMainEvent, ...args: any[]) => void

export type DaemonSendHandlerTable = Partial<Record<MappedChannel, DaemonSendHandler>>

/** True for the daemon's 404 (unknown agent, unknown file). */
export function isNotFound(err: unknown): boolean {
  return err instanceof DaemonError && err.status === 404
}

/** The agent running at `filePath`: GET /files/agent (W1-E, the daemon's own path → id rule), else null. */
export async function findRunningAgent(client: DaemonClient, filePath: string): Promise<string | null> {
  try {
    const info = await client.request<{ agentId: string | null; loaded: boolean }>('GET', '/files/agent', { query: { path: filePath } })
    return info.loaded ? info.agentId : null
  } catch (err) {
    if (err instanceof DaemonError && (err.status === 404 || err.status === 400)) return null
    throw err
  }
}

export const enc = encodeURIComponent

/**
 * Every loaded agent's status, in one GET /agents?include=status. A daemon
 * from before that query answers summaries: each status is then read on its
 * own, and an agent whose read fails is left out after `onError` (which may
 * throw to fail the whole read).
 */
export async function readAgentStatuses(client: DaemonClient, onError: (agent: AgentSummary, err: unknown) => void = () => {}): Promise<AgentStatus[]> {
  const agents = await client.request<Array<AgentSummary | AgentStatus>>('GET', '/agents', { query: { include: 'status' } })
  if (agents.every((agent) => 'runtimeState' in agent)) return agents as AgentStatus[]
  const statuses = await Promise.all(agents.map((agent) =>
    client.request<AgentStatus>('GET', `/agents/${enc(agent.id)}/status`).catch((err: unknown) => { onError(agent, err); return null })))
  return statuses.filter((status): status is AgentStatus => status !== null)
}
