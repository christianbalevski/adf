import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { McpAccessState } from '../../shared/types/mcp-access.types'
import { canonicalizePath } from '../utils/tracked-paths'

/**
 * Which agent may use which MCP server of the runtime's settings, and with
 * which variables of its own.
 *
 * Saved in the runtime's settings, never in an agent file. A grant names the
 * agent (its id and its file's path, so a copy, a clone or a file from someone
 * else has none), the server, and a keyed digest of the variables the agent
 * supplies (accessContent). With other variables the server does not start for
 * that agent until the owner allows them. The digest hides values; its key is
 * random per grant.
 */

/** The agents in the `reviewedAgents` setting: a map, or the older list of ids. */
export function acceptedIds(reviewed: unknown): string[] {
  if (Array.isArray(reviewed)) return reviewed.map(String)
  return reviewed && typeof reviewed === 'object' ? Object.keys(reviewed) : []
}

export const MCP_ACCESS_KEY = 'mcpServerAccess'

export interface McpAccessSettings {
  get(key: string): unknown
  set?(key: string, value: unknown): void
  /** False while a change of `key` is in memory only (FileSettingsStore). */
  isSaved?(key: string): boolean
}

export interface McpAccessAgent {
  agentId: string
  filePath: string
}

interface Grant {
  agentId: string
  file: string
  server: string
  salt: string
  digest: string
  allowedAt: number
}

interface Stored {
  grants: Grant[]
  /** Agents the owner had accepted before this setting existed: see adopt(). */
  pending: string[]
}

export interface McpAccessListener {
  /** The owner allowed or revoked `server` for this agent. */
  changed(server: string, allowed: boolean): void
}

const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin'

function fileKey(filePath: string): string {
  const path = canonicalizePath(filePath)
  return CASE_INSENSITIVE_FS ? path.toLowerCase() : path
}

function digestOf(salt: string, content: string): string {
  return createHmac('sha256', Buffer.from(salt, 'hex')).update(content, 'utf8').digest('hex')
}

function isGrant(value: unknown): value is Grant {
  const g = value as Partial<Grant> | null
  return !!g && typeof g === 'object'
    && typeof g.agentId === 'string' && g.agentId !== ''
    && typeof g.file === 'string' && g.file !== ''
    && typeof g.server === 'string'
    && typeof g.salt === 'string' && /^[0-9a-f]{64}$/.test(g.salt)
    && typeof g.digest === 'string' && /^[0-9a-f]{64}$/.test(g.digest)
}

const NOT_SAVED = 'The runtime settings could not be saved.'
const instances = new WeakMap<McpAccessSettings, McpAccessGrants>()

export class McpAccessGrants {
  private readonly attached = new Map<McpAccessListener, McpAccessAgent>()

  private constructor(private readonly settings: McpAccessSettings) {
    this.startOnce()
  }

  /** One per settings store: a change made in a route reaches the running agent. */
  static for(settings: McpAccessSettings): McpAccessGrants {
    let grants = instances.get(settings)
    if (!grants) {
      grants = new McpAccessGrants(settings)
      instances.set(settings, grants)
    }
    return grants
  }

  /** The first run with this setting: the agents accepted until now are the existing ones. */
  private startOnce(): void {
    try {
      if (this.settings.get(MCP_ACCESS_KEY) !== undefined) return
      this.write({ grants: [], pending: acceptedIds(this.settings.get('reviewedAgents')) })
    } catch (err) {
      console.error('[McpAccess] Settings could not be read:', err)
    }
  }

  /** Unreadable settings mean no grants. */
  private read(): Stored {
    try {
      const stored = this.settings.get(MCP_ACCESS_KEY) as Partial<Stored> | undefined
      return {
        grants: Array.isArray(stored?.grants) ? stored.grants.filter(isGrant) : [],
        pending: Array.isArray(stored?.pending) ? stored.pending.filter((id): id is string => typeof id === 'string') : [],
      }
    } catch (err) {
      console.error('[McpAccess] Settings could not be read; no agent may use a server that needs it:', err)
      return { grants: [], pending: [] }
    }
  }

  state(agent: McpAccessAgent, server: string, content: string): McpAccessState {
    const file = fileKey(agent.filePath)
    const grant = this.read().grants.find(g => g.agentId === agent.agentId && g.file === file && g.server === server)
    if (!grant) return 'off'
    return timingSafeEqual(Buffer.from(grant.digest, 'hex'), Buffer.from(digestOf(grant.salt, content), 'hex')) ? 'allowed' : 'changed'
  }

  /** Throws, and changes nothing, when it cannot be saved. */
  allow(agent: McpAccessAgent, server: string, content: string, { tell = true } = {}): void {
    this.allowAll(agent, [{ server, content }])
    if (tell) this.tell(agent, server, true)
  }

  private allowAll(agent: McpAccessAgent, servers: Array<{ server: string; content: string }>): void {
    const before = this.read()
    const file = fileKey(agent.filePath)
    const names = servers.map(s => s.server)
    const added = servers.map(({ server, content }): Grant => {
      const salt = randomBytes(32).toString('hex')
      return { agentId: agent.agentId, file, server, salt, digest: digestOf(salt, content), allowedAt: Date.now() }
    })
    const others = before.grants.filter(g => !(g.agentId === agent.agentId && g.file === file && names.includes(g.server)))
    if (this.write({ ...before, grants: [...others, ...added] })) return
    this.write(before)
    throw new Error(`${NOT_SAVED} The server stays off for this agent.`)
  }

  /** Ends the server for a running agent now; throws when that could not be saved. */
  revoke(agent: McpAccessAgent, server: string): void {
    const file = fileKey(agent.filePath)
    const before = this.read()
    const saved = this.write({ ...before, grants: before.grants.filter(g => !(g.agentId === agent.agentId && g.file === file && g.server === server)) })
    this.tell(agent, server, false)
    if (!saved) throw new Error(`The server is off for this agent now, but may be on again after a restart. ${NOT_SAVED}`)
  }

  isPending(agentId: string): boolean {
    return this.read().pending.includes(agentId)
  }

  /**
   * Once per agent that the owner had accepted before this setting existed:
   * it keeps the servers it uses without variables of its own (`servers`).
   */
  adopt(agent: McpAccessAgent, servers: string[], content: string): void {
    if (!this.isPending(agent.agentId)) return
    if (servers.length) this.allowAll(agent, servers.map(server => ({ server, content })))
    this.settle([agent.agentId])
  }

  settle(agentIds: readonly string[]): void {
    const now = this.read()
    if (!this.write({ ...now, pending: now.pending.filter(id => !agentIds.includes(id)) })) console.error(`[McpAccess] ${NOT_SAVED}`)
  }

  /** An agent's file was renamed or moved by the runtime: its grants follow. */
  moved(from: string, to: string): void {
    const [oldKey, newKey] = [fileKey(from), fileKey(to)]
    for (const agent of this.attached.values()) if (fileKey(agent.filePath) === oldKey) agent.filePath = to
    if (oldKey === newKey) return
    const now = this.read()
    if (!now.grants.some(g => g.file === oldKey)) return
    const grants = now.grants.filter(g => g.file !== newKey).map(g => (g.file === oldKey ? { ...g, file: newKey } : g))
    if (!this.write({ ...now, grants })) console.error(`[McpAccess] A moved agent file: ${NOT_SAVED} Its MCP servers may be off after a restart.`)
  }

  /** `agent` is kept as it is: moved() updates its path. Returns the detach function. */
  attach(agent: McpAccessAgent, listener: McpAccessListener): () => void {
    this.attached.set(listener, agent)
    return () => { this.attached.delete(listener) }
  }

  private write(value: Stored): boolean {
    if (!this.settings.set) return false
    try {
      this.settings.set(MCP_ACCESS_KEY, value)
      return this.settings.isSaved?.(MCP_ACCESS_KEY) ?? true
    } catch (err) {
      console.error('[McpAccess] Settings could not be saved:', err)
      return false
    }
  }

  private tell(agent: McpAccessAgent, server: string, allowed: boolean): void {
    const file = fileKey(agent.filePath)
    for (const [listener, a] of [...this.attached]) if (a.agentId === agent.agentId && fileKey(a.filePath) === file) listener.changed(server, allowed)
  }
}
