import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { BindingSummary } from '../../shared/types/adf-v02.types'
import type { HostBindingContext } from '../../shared/utils/host-stream-bindings'
import { canonicalizePath } from '../utils/tracked-paths'

/**
 * The owner's switch per host stream binding ("Allow on this computer").
 *
 * Saved in the runtime's settings, never in an agent file. A grant names the
 * agent (its id and its file's path, so a copy, a clone or a file from
 * someone else has none), the binding id, and a keyed digest of the binding's
 * whole content (pinHostBinding). The first time a binding does not match, its
 * grant is replaced by a note that it changed: it is off until the owner
 * switches it on again, also when the change is taken back. The digest hides
 * environment values; the key is random per grant.
 */

export const HOST_BINDING_GRANTS_KEY = 'hostStreamBindings'

export interface HostBindingSettings {
  get(key: string): unknown
  set?(key: string, value: unknown): void
  /** False while a change of `key` is in memory only (FileSettingsStore). */
  isSaved?(key: string): boolean
}

interface HostBindingGrant {
  agentId: string
  file: string
  bindingId: string
  salt: string
  digest: string
  allowedAt: number
}

/** In place of a grant whose binding changed. */
interface ChangedBinding {
  agentId: string
  file: string
  bindingId: string
  changedAt: number
}

type StoredBinding = HostBindingGrant | ChangedBinding

export interface HostBindingAgent {
  agentId: string
  filePath: string
}

export type HostBindingSwitch = 'on' | 'off' | 'changed'

/** What a running agent's stream bindings need of the grants. */
export interface HostBindingGate {
  allowed(bindingId: string, content: string): boolean
  /** The agent's declared host bindings are only these now: what was allowed for others is dropped. */
  keepOnly(bindingIds: readonly string[]): void
  /** Hear about switches, and let the owner's list read what runs. Returns the detach function. */
  attach(agent: HostBindingListener): () => void
}

export interface HostBindingListener {
  switched(bindingId: string, on: boolean): void
  bindings(): BindingSummary[]
  /** How this agent's connection ids and folders resolve now. */
  context: HostBindingContext
}

const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin'

function fileKey(filePath: string): string {
  const path = canonicalizePath(filePath)
  return CASE_INSENSITIVE_FS ? path.toLowerCase() : path
}

function digestOf(salt: string, content: string): string {
  return createHmac('sha256', Buffer.from(salt, 'hex')).update(content, 'utf8').digest('hex')
}

function isStored(value: unknown): value is StoredBinding {
  const entry = value as Partial<HostBindingGrant & ChangedBinding> | null
  return !!entry && typeof entry === 'object'
    && typeof entry.agentId === 'string' && entry.agentId !== ''
    && typeof entry.file === 'string' && entry.file !== ''
    && typeof entry.bindingId === 'string'
    && (isGrant(entry as StoredBinding) || typeof entry.changedAt === 'number')
}

function isGrant(entry: StoredBinding): entry is HostBindingGrant {
  const { salt, digest, changedAt } = entry as Partial<HostBindingGrant & ChangedBinding>
  return changedAt === undefined
    && typeof salt === 'string' && /^[0-9a-f]{64}$/.test(salt)
    && typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest)
}

function matches(grant: HostBindingGrant, content: string): boolean {
  return timingSafeEqual(Buffer.from(grant.digest, 'hex'), Buffer.from(digestOf(grant.salt, content), 'hex'))
}

const instances = new WeakMap<HostBindingSettings, HostBindingGrants>()

export class HostBindingGrants {
  private readonly attached = new Map<HostBindingListener, HostBindingAgent>()

  private constructor(private readonly settings: HostBindingSettings) {}

  /** One per settings store: a switch made in a route reaches the running agent. */
  static for(settings: HostBindingSettings): HostBindingGrants {
    let grants = instances.get(settings)
    if (!grants) {
      grants = new HostBindingGrants(settings)
      instances.set(settings, grants)
    }
    return grants
  }

  /** Unreadable settings mean no grants: everything is off. */
  private read(): StoredBinding[] {
    try {
      const stored = this.settings.get(HOST_BINDING_GRANTS_KEY)
      return Array.isArray(stored) ? stored.filter(isStored) : []
    } catch (err) {
      console.error('[HostBindings] Settings could not be read; no host binding is allowed:', err)
      return []
    }
  }

  private find(agent: HostBindingAgent, bindingId: string): StoredBinding | undefined {
    const file = fileKey(agent.filePath)
    return this.read().find(g => g.agentId === agent.agentId && g.file === file && g.bindingId === bindingId)
  }

  /** The switch for the binding as it is now. A grant that does not match it is dropped here for good. */
  state(agent: HostBindingAgent, bindingId: string, content: string): HostBindingSwitch {
    const grant = this.find(agent, bindingId)
    if (!grant) return 'off'
    if (!isGrant(grant)) return 'changed'
    if (matches(grant, content)) return 'on'
    const changed: ChangedBinding = { agentId: grant.agentId, file: grant.file, bindingId, changedAt: Date.now() }
    if (!this.write(this.read().map(g => (isGrant(g) && g.salt === grant.salt ? changed : g)))) {
      console.error(`[HostBindings] ${JSON.stringify(bindingId)} of agent ${agent.agentId} changed and is off, but the runtime settings could not be saved.`)
    }
    return 'changed'
  }

  /** A binding that is gone from the file, or runs no host process now, is not allowed when it comes back. */
  keepOnly(agent: HostBindingAgent, bindingIds: readonly string[]): void {
    const file = fileKey(agent.filePath)
    const grants = this.read()
    const kept = grants.filter(g => g.agentId !== agent.agentId || g.file !== file || bindingIds.includes(g.bindingId))
    if (kept.length < grants.length && !this.write(kept)) console.error('[HostBindings] The runtime settings could not be saved.')
  }

  gate(agent: HostBindingAgent): HostBindingGate {
    // The path is this agent's current one: moved() keeps it up to date.
    const current = { ...agent }
    return {
      allowed: (bindingId, content) => this.state(current, bindingId, content) === 'on',
      keepOnly: bindingIds => this.keepOnly(current, bindingIds),
      attach: (listener) => {
        this.attached.set(listener, current)
        return () => { this.attached.delete(listener) }
      },
    }
  }

  /** Switch one binding on. Throws, and leaves it off, when that cannot be saved. */
  allow(agent: HostBindingAgent, bindingId: string, content: string): void {
    const before = this.read()
    const salt = randomBytes(32).toString('hex')
    const grant: HostBindingGrant = {
      agentId: agent.agentId, file: fileKey(agent.filePath), bindingId, salt, digest: digestOf(salt, content), allowedAt: Date.now(),
    }
    const others = this.without(before, agent, bindingId)
    if (!this.write([...others, grant])) {
      this.write(others)
      throw new Error('The runtime settings could not be saved. The host binding stays off.')
    }
    this.tell(agent, bindingId, true)
  }

  /** Switch one binding off. It stops now; throws when that could not be saved. */
  revoke(agent: HostBindingAgent, bindingId: string): void {
    const saved = this.write(this.without(this.read(), agent, bindingId))
    this.tell(agent, bindingId, false)
    if (!saved) throw new Error('The host binding is off now, but the runtime settings could not be saved: it may be on again after a restart.')
  }

  /** An agent's file was renamed or moved by the runtime: its grants follow. */
  moved(from: string, to: string): void {
    const [oldKey, newKey] = [fileKey(from), fileKey(to)]
    for (const agent of this.attached.values()) if (fileKey(agent.filePath) === oldKey) agent.filePath = to
    if (oldKey === newKey) return
    const grants = this.read()
    if (!grants.some(g => g.file === oldKey)) return
    const saved = this.write(grants.filter(g => g.file !== newKey).map(g => (g.file === oldKey ? { ...g, file: newKey } : g)))
    if (!saved) console.error('[HostBindings] A moved agent file: the runtime settings could not be saved, so its host bindings may be off after a restart.')
  }

  /** The stream bindings of a running agent; null when it does not run. */
  running(agent: HostBindingAgent): HostBindingListener | null {
    return this.listenersOf(agent)[0] ?? null
  }

  private listenersOf(agent: HostBindingAgent): HostBindingListener[] {
    const file = fileKey(agent.filePath)
    return [...this.attached].filter(([, a]) => a.agentId === agent.agentId && fileKey(a.filePath) === file).map(([listener]) => listener)
  }

  private without(grants: StoredBinding[], agent: HostBindingAgent, bindingId: string): StoredBinding[] {
    const file = fileKey(agent.filePath)
    return grants.filter(g => !(g.agentId === agent.agentId && g.file === file && g.bindingId === bindingId))
  }

  private write(grants: StoredBinding[]): boolean {
    if (!this.settings.set) return false
    try {
      this.settings.set(HOST_BINDING_GRANTS_KEY, grants)
      return this.settings.isSaved?.(HOST_BINDING_GRANTS_KEY) ?? true
    } catch (err) {
      console.error('[HostBindings] Settings could not be saved:', err)
      return false
    }
  }

  private tell(agent: HostBindingAgent, bindingId: string, on: boolean): void {
    for (const listener of this.listenersOf(agent)) listener.switched(bindingId, on)
  }
}
