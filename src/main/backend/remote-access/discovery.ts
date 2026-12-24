import { checkRemoteDaemonUrl } from '../../../shared/utils/remote-backend-url'
import type { NetworkPeer } from '../../../shared/types/remote-access.types'
import type { RemoteDiscoveryEntry, RemoteDiscoveryUpdate } from '../../../shared/types/remote-access-ipc.types'

/**
 * Settings → Connections, the Not paired rows
 * (docs/design/remote-access.md §5.1, §9.1; settings-scopes.md §5.1): the ADF computers with remote
 * access on, read from the one discovery feed of this computer, the ADF
 * daemon's, which the mesh peer list reads too (GET /network/peers, re-read
 * on its `peers_changed` push).
 *
 * Runs only while the section is open (start/stop). Nothing here sees or
 * sends a token.
 */

const POLL_MS = 5_000

/** One discovery feed: the entries with both capabilities, and its `peers_changed` stream. */
export interface PeerFeed {
  /** The peers now; `waitMs` lets a browser that just started hear answers. */
  peers(opts?: { waitMs?: number }): Promise<NetworkPeer[]>
  /** `peers_changed`. */
  subscribe(listener: () => void): () => void
  /** Why the feed is limited (mDNS not available), or null. */
  problem(): string | null
}

export interface DiscoveryDeps {
  onUpdate: (update: RemoteDiscoveryUpdate) => void
  /** The fingerprints of every saved connection ("Paired"): cli-remotes.json and the remote URL of studio-backend.json. */
  pairedFingerprints: () => ReadonlySet<string>
  /** This computer's own daemon fingerprint, left out of the list. */
  ownFingerprint?: () => string | null
  /** This computer's discovery feed now; null while it cannot be read (no daemon yet). */
  feed: () => PeerFeed | null
  pollMs?: number
  log?: Pick<Console, 'log' | 'warn'>
}

/** `http://host:port` with an IPv6 literal bracketed. */
export function hostUrl(address: string, port: number): string {
  return `http://${address.includes(':') ? `[${address}]` : address}:${port}`
}

export class RemoteDiscovery {
  private peers: NetworkPeer[] = []
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false
  private feed: PeerFeed | null = null
  private unsubscribe: (() => void) | null = null
  private generation = 0
  private last: RemoteDiscoveryUpdate | null = null
  private readonly log: Pick<Console, 'log' | 'warn'>

  constructor(private readonly deps: DiscoveryDeps) {
    this.log = deps.log ?? console
  }

  get isRunning(): boolean {
    return this.running
  }

  /** The list last sent while running; null when stopped (the Connection page reads it). */
  snapshot(): RemoteDiscoveryUpdate | null {
    return this.running ? this.last : null
  }

  start(): void {
    if (this.running) {
      this.emit()
      return
    }
    this.running = true
    this.generation++
    this.peers = []
    this.log.log('[Remote access] Looking for ADF computers (the discovery feed: this network and the tailnet)')
    this.emit()
    void this.read(this.generation, 2_000)
    this.timer = setInterval(() => void this.read(this.generation, 0), this.deps.pollMs ?? POLL_MS)
    this.timer.unref?.()
  }

  stop(): void {
    if (!this.running) return
    this.running = false
    this.generation++
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.unsubscribe?.()
    this.unsubscribe = null
    this.feed = null
    this.peers = []
    this.log.log('[Remote access] Stopped looking for ADF computers')
  }

  /** The list: tailnet before LAN, then by name. */
  entries(): RemoteDiscoveryEntry[] {
    const paired = this.deps.pairedFingerprints()
    const own = this.deps.ownFingerprint?.() ?? null
    const out: RemoteDiscoveryEntry[] = []
    for (const peer of this.peers) {
      const remote = peer.remote
      if (!remote || remote.fingerprint === own) continue
      let address: string
      try { address = new URL(remote.url).hostname.replace(/^\[|\]$/g, '') } catch { continue }
      const kind = checkRemoteDaemonUrl(remote.url).kind
      out.push({
        fingerprint: remote.fingerprint,
        name: peer.name,
        url: remote.url,
        address,
        kind: remote.kind,
        encrypted: kind === 'tailnet' || kind === 'https',
        pairingOpen: remote.pairingOpen,
        alreadyPaired: paired.has(remote.fingerprint),
      })
    }
    return out.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'tailnet' ? -1 : 1))
  }

  /** Re-read the feed (its `peers_changed`), or re-send the list (the saved remote changed: "Already paired"). */
  refresh(): void {
    if (this.running) void this.read(this.generation, 0)
  }

  private emit(): void {
    const feed = this.feed
    this.last = {
      entries: this.entries(),
      browsing: !!feed && feed.problem() === null,
      problem: feed ? feed.problem() : this.running ? 'Studio is not connected to the local server yet.' : null,
    }
    this.deps.onUpdate(this.last)
  }

  private async read(generation: number, waitMs: number): Promise<void> {
    const feed = this.deps.feed()
    if (feed !== this.feed) {
      this.unsubscribe?.()
      this.feed = feed
      this.unsubscribe = feed ? feed.subscribe(() => this.refresh()) : null
    }
    let peers: NetworkPeer[] = []
    try {
      peers = feed ? await feed.peers({ waitMs }) : []
    } catch (err) {
      this.log.warn(`[Remote access] Could not read the discovery feed: ${err instanceof Error ? err.message : String(err)}`)
      peers = this.peers
    }
    if (generation !== this.generation || !this.running) return
    this.peers = peers
    this.emit()
  }
}

/** The ADF daemon's feed (local mode): GET /network/peers, re-read on its `peers_changed` push. */
export class DaemonPeerFeed implements PeerFeed {
  private readonly listeners = new Set<() => void>()

  constructor(private readonly request: (path: string) => Promise<{ peers: NetworkPeer[] }>) {}

  async peers(opts: { waitMs?: number } = {}): Promise<NetworkPeer[]> {
    const wait = Math.min(Math.max(Math.round(opts.waitMs ?? 0), 0), 5_000)
    return (await this.request(`/network/peers${wait ? `?wait=${wait}` : ''}`)).peers ?? []
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  problem(): string | null {
    return null
  }

  /** The daemon pushed `peers_changed` (remote_access topic). */
  changed(): void {
    for (const listener of this.listeners) listener()
  }
}
