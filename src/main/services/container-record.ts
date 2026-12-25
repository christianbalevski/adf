import type { ContainerPhase } from '../../shared/types/compute.types'
import type { NetworkRule } from '../../shared/utils/agent-network'
import type { NetworkRelay } from './network-relay'

export interface ContainerPhaseInfo {
  phase: ContainerPhase
  detail?: string
}

export interface ProvisionFailure {
  message: string
  at: number
  image: string
  identity: { kind: 'shared' } | { kind: 'agent'; agentId: string; agentName: string }
}

/**
 * What is true of one run of a container, from its start to its stop. The
 * whole object is replaced when the run ends, so nothing carries over, and
 * work still in flight for the old run settles on the old object.
 */
export class ContainerRun {
  /** The pip packages and the network limit this runtime finished preparing it with. */
  prepared?: string
  /** Workspace path → its mkdir, in flight or done. */
  readonly workspaces = new Map<string, Promise<void>>()
  /** The desktop was asked for, whether or not it came up. */
  desktopRequested = false
  /** Desktop bring-up, in flight or done; cleared by a failure so it can be retried. */
  desktop?: Promise<void>
  /** The display daemons, within that bring-up. */
  stackStarting?: Promise<void>
  stackStarted = false
  /** The way out to the allowed sites. */
  relay?: NetworkRelay
  /** Loopback tunnel for a VM or a network-restricted container. */
  desktopTunnel?: { port: number | null; close(): void }
  /** Chromium's renderer passed the runtime probe. */
  browserVerified = false
  /** A browser process was present on the last poll. */
  browserSeen = false
  /** The Computer tab was announced ('browser-session'). */
  browserAnnounced = false
}

/** Everything PodmanService remembers about one container name. */
export class ContainerRecord {
  // Until changed: this belongs to the name, whether or not a container exists.
  /** The agent's network limit. Its desktop is reached through a tunnel then. */
  network?: NetworkRule
  /** Last known phase; containerPhase() inspects when it is unknown. */
  phase?: ContainerPhaseInfo & { agentId?: string }
  /** Why the last setup failed. The container was removed, so this is the only
   *  trace the UI can show; kept until a setup succeeds or the row is removed. */
  failure?: ProvisionFailure
  /** The one bring-up in flight, shared by concurrent callers. */
  starting?: Promise<void>
  /** Being rebuilt: the next creation installs current packages. */
  rebuilding = false
  /** The memory setting being applied, in line, or failed at `failedAt`. Without
   *  a setting it only orders the next apply after the last. */
  memorySync?: { setting?: unknown; done: Promise<void>; failedAt?: number }
  /** Browser-process poll timer (self-rescheduling). */
  watcher?: ReturnType<typeof setTimeout>

  // Until the container is removed.
  /** Published noVNC host port; null when it has none, undefined when not read yet. */
  novncPort?: number | null
  /** The native Chromium compatibility shim is installed. */
  shimInstalled = false

  // Until the container stops.
  run = new ContainerRun()

  endRun(): void {
    this.run.relay?.close()
    this.run.desktopTunnel?.close()
    this.run = new ContainerRun()
  }

  /** The container is gone, and everything stored in it. */
  removed(): void {
    this.endRun()
    this.novncPort = undefined
    this.shimInstalled = false
    this.failure = undefined
  }
}
