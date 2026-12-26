import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { McpAccessState } from '../../shared/types/mcp-access.types'
import { canonicalizePath } from '../utils/tracked-paths'

/**
 * Which agent may use which MCP server of the runtime's settings, and with
 * which variables of its own.
 *
 * Saved in the runtime's settings, never in an agent file. A grant names the
 * agent (its id and its file's path, so a copy, a clone or a file from someone
 * else has none), the server, what that server holds of the owner (accessCovers)
 * and a keyed digest of the variables the agent supplies (accessContent). With
 * other variables, or a server that holds more, it does not start for that
 * agent until the owner allows it. The digest hides values; its key is random
 * per grant. A revoke is kept too: only the owner lifts it.
 */

/** The agents in the `reviewedAgents` setting: a map, or the older list of ids. */
function acceptedIds(reviewed: unknown): string[] {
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

/** One use of a server, as a grant covers it. */
export interface AccessUse {
  server: string
  /** The agent's variables (accessContent). */
  content: string
  /** The server and what it holds of the owner (accessCovers). */
  covers: string[]
}

interface Place {
  agentId: string
  file: string
  server: string
}

interface Grant extends Place {
  covers: string[]
  salt: string
  digest: string
  allowedAt: number
}

interface Stored {
  grants: Grant[]
  revoked: Place[]
  /** Agents the owner had accepted before this setting existed, until settle(). */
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

function isPlace(value: unknown): value is Place {
  const p = value as Partial<Place> | null
  return !!p && typeof p === 'object'
    && typeof p.agentId === 'string' && p.agentId !== ''
    && typeof p.file === 'string' && p.file !== ''
    && typeof p.server === 'string'
}

function isGrant(value: unknown): value is Grant {
  const g = value as Partial<Grant>
  return isPlace(value)
    && Array.isArray(g.covers) && g.covers.every(c => typeof c === 'string')
    && typeof g.salt === 'string' && /^[0-9a-f]{64}$/.test(g.salt)
    && typeof g.digest === 'string' && /^[0-9a-f]{64}$/.test(g.digest)
}

/** Matches this agent, file and server. */
function at(agent: McpAccessAgent, server: string): (place: Place) => boolean {
  const file = fileKey(agent.filePath)
  return place => place.agentId === agent.agentId && place.file === file && place.server === server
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
      this.write({ grants: [], revoked: [], pending: acceptedIds(this.settings.get('reviewedAgents')) })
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
        revoked: Array.isArray(stored?.revoked) ? stored.revoked.filter(isPlace) : [],
        pending: Array.isArray(stored?.pending) ? stored.pending.filter((id): id is string => typeof id === 'string') : [],
      }
    } catch (err) {
      console.error('[McpAccess] Settings could not be read; no agent may use a server that needs it:', err)
      return { grants: [], revoked: [], pending: [] }
    }
  }

  /** `variables: false` leaves them out: they cannot be read now. */
  state(agent: McpAccessAgent, use: AccessUse, { variables = true } = {}): Exclude<McpAccessState, 'not_needed'> {
    const { grants, revoked } = this.read()
    const here = at(agent, use.server)
    if (revoked.some(here)) return 'revoked'
    const grant = grants.find(here)
    if (!grant) return 'off'
    const sameVariables = !variables || timingSafeEqual(Buffer.from(grant.digest, 'hex'), Buffer.from(digestOf(grant.salt, use.content), 'hex'))
    return sameVariables && use.covers.every(c => grant.covers.includes(c)) ? 'allowed' : 'changed'
  }

  /** The owner's answer, also after a revoke. Throws, and changes nothing, when it cannot be saved. */
  allow(agent: McpAccessAgent, use: AccessUse, { tell = true } = {}): void {
    const before = this.read()
    const here = at(agent, use.server)
    const salt = randomBytes(32).toString('hex')
    const grant: Grant = {
      agentId: agent.agentId, file: fileKey(agent.filePath), server: use.server, covers: use.covers,
      salt, digest: digestOf(salt, use.content), allowedAt: Date.now(),
    }
    if (!this.write({ ...before, grants: [...before.grants.filter(g => !here(g)), grant], revoked: before.revoked.filter(r => !here(r)) })) {
      this.write(before)
      throw new Error(`${NOT_SAVED} The server stays off for this agent.`)
    }
    if (tell) this.tell(agent, use.server, true)
  }

  /** Ends the server for a running agent now; throws when that could not be saved. */
  revoke(agent: McpAccessAgent, server: string): void {
    const before = this.read()
    const here = at(agent, server)
    const saved = this.write({
      ...before,
      grants: before.grants.filter(g => !here(g)),
      revoked: [...before.revoked.filter(r => !here(r)), { agentId: agent.agentId, file: fileKey(agent.filePath), server }],
    })
    this.tell(agent, server, false)
    if (!saved) throw new Error(`The server is off for this agent now, but may be on again after a restart. ${NOT_SAVED}`)
  }

  /** The agent no longer has the server. A revoke stays. */
  forget(agent: McpAccessAgent, server: string): void {
    const now = this.read()
    const here = at(agent, server)
    if (now.grants.some(here)) this.save({ ...now, grants: now.grants.filter(g => !here(g)) })
  }

  /** The answers so far; the function returned puts them back. */
  remember(agent: McpAccessAgent, server: string): (agentNow: McpAccessAgent) => void {
    const { grants, revoked } = this.read()
    const here = at(agent, server)
    const [grant, revoke] = [grants.find(here), revoked.find(here)]
    return (agentNow) => {
      const now = this.read()
      const file = fileKey(agentNow.filePath)
      const isNow = at(agentNow, server)
      this.save({
        ...now,
        grants: [...now.grants.filter(g => !isNow(g)), ...(grant ? [{ ...grant, file }] : [])],
        revoked: [...now.revoked.filter(r => !isNow(r)), ...(revoke ? [{ ...revoke, file }] : [])],
      })
    }
  }

  /** The runtime deleted or replaced this file: what comes to its path later is another one. */
  forgetFile(filePath: string): void {
    const file = fileKey(filePath)
    const now = this.read()
    if (![...now.grants, ...now.revoked].some(p => p.file === file)) return
    this.save({ ...now, grants: now.grants.filter(g => g.file !== file), revoked: now.revoked.filter(r => r.file !== file) })
  }

  /** The agents accepted before this setting existed that were not gone through yet. */
  pending(): string[] {
    return this.read().pending
  }

  /** They were gone through, once: a file that turns up later is a new one. `undecided` are gone through again. */
  settle(undecided: string[]): void {
    this.save({ ...this.read(), pending: undecided })
  }

  /** An agent's file was renamed or moved by the runtime: its grants follow. */
  moved(from: string, to: string): void {
    const [oldKey, newKey] = [fileKey(from), fileKey(to)]
    for (const agent of this.attached.values()) if (fileKey(agent.filePath) === oldKey) agent.filePath = to
    if (oldKey === newKey) return
    const now = this.read()
    if (![...now.grants, ...now.revoked].some(p => p.file === oldKey)) return
    const follow = <T extends Place>(places: T[]): T[] => places.filter(p => p.file !== newKey).map(p => (p.file === oldKey ? { ...p, file: newKey } : p))
    if (!this.write({ ...now, grants: follow(now.grants), revoked: follow(now.revoked) })) console.error(`[McpAccess] A moved agent file: ${NOT_SAVED} Its MCP servers may be off after a restart.`)
  }

  /** `agent` is kept as it is: moved() updates its path. Returns the detach function. */
  attach(agent: McpAccessAgent, listener: McpAccessListener): () => void {
    this.attached.set(listener, agent)
    return () => { this.attached.delete(listener) }
  }

  private save(value: Stored): void {
    if (!this.write(value)) console.error(`[McpAccess] ${NOT_SAVED}`)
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

  /** A running agent starts or ends the server now. */
  tell(agent: McpAccessAgent, server: string, allowed: boolean): void {
    const file = fileKey(agent.filePath)
    for (const [listener, a] of [...this.attached]) if (a.agentId === agent.agentId && fileKey(a.filePath) === file) listener.changed(server, allowed)
  }
}
