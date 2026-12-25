import type { ContentBlock } from '../../shared/types/provider.types'
import { limitRefusal, type FetchGuardOptions } from '../utils/ssrf-guard'
import { pinnedFetch } from '../utils/guarded-fetch'
import { effectiveNetwork, networkLabel, type NetworkRule, type NetworkSetting } from '../../shared/utils/agent-network'
import { intersectNetwork, matchesDomain, parseNetwork, readNetworkFile } from './network-rules'

/** What a network limit takes away, whichever sites it allows. Completes "This agent has a network limit, so it cannot …". */
const REFUSED = {
  hostPackages: 'install packages on this computer',
  remoteMcp: 'use MCP servers at a URL, on this computer or in the shared container. Local programs run in its own workspace',
  mcpSignIn: 'sign in to an MCP server on this computer',
  streamBindings: 'open stream bindings',
  channels: 'change its channels or their sign-in',
  modelSignIn: 'change the sign-in of its model providers',
  modelParams: 'add its own parameters to model requests',
  childRoutes: 'choose the channels, model providers, their sign-in or model request parameters of a new agent',
} as const

/** The parts of an agent's config that decide where its data can go. */
type Routes = { adapters?: object; providers?: object }
type Messaging = { messaging?: { visibility?: string } }

/** Raw parameters for model requests, as text. They reach the provider as they
 * are, and can make it open an address. Every model in a config can have them
 * (main, loops, compaction), so this looks everywhere in it. */
function rawParams(value: unknown): string[] {
  if (!value || typeof value !== 'object') return []
  return Object.entries(value).flatMap(([key, part]) => key !== 'params' && key !== 'provider_params' ? rawParams(part)
    : part && Object.keys(part).length ? [JSON.stringify(part)] : [])
}

/** The agent has its own provider or request parameters. A limit does not take them away. */
export function hasOwnModelSetup(config: Routes): boolean {
  return Object.keys(config.providers ?? {}).length > 0 || rawParams(config).length > 0
}

/** The limits in the files of agents that are not loaded (NETWORK_FILE's text), and how many files could not be read. */
export interface UnloadedLimits { files: { id: string; text: string | null }[]; unreadable: number }

/** What the owner saved for an agent. A broken entry never means no limit. */
function savedNetwork(value: unknown): NetworkSetting {
  if ((value as { mode?: unknown } | null)?.mode === 'unlimited') return { mode: 'unlimited' }
  try { return parseNetwork(value) } catch { return { mode: 'offline' } }
}

/** The owner's limits in the compute settings, by agent ID. */
function ownerLimits(compute: unknown): (id: string) => NetworkSetting | undefined {
  const rules = (compute as { networks?: unknown } | null | undefined)?.networks
  if (rules === undefined) return () => undefined
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) return () => ({ mode: 'offline' })
  const saved = new Map(Object.entries(rules).map(([id, rule]) => [id, savedNetwork(rule)]))
  return id => saved.get(id)
}

/**
 * The network limits of this runtime's agents: the owner's settings as they
 * were at startup, and the rule each loaded agent file carries. One object is
 * made at startup and passed to everything that opens a connection or starts
 * a program for an agent. Everything else asks it; nothing else keeps a rule.
 */
export class AgentNetworks {
  private readonly atStart: ReturnType<typeof ownerLimits>
  /** By agent ID. An entry without a rule: the file was read and has none. */
  private readonly files = new Map<string, NetworkRule | undefined>()

  /** `compute` reads the runtime's compute settings as they are now, `unloaded` the files in its folders. */
  constructor(
    private readonly compute: () => unknown = () => undefined,
    private readonly unloaded: () => Promise<UnloadedLimits> = async () => ({ files: [], unreadable: 0 }),
  ) {
    this.atStart = ownerLimits(compute())
  }

  /** What the owner has saved for this agent by now. It applies after a restart. */
  saved(id: string): NetworkSetting | undefined {
    return ownerLimits(this.compute())(id)
  }

  /** Take over the rule in a file (NETWORK_FILE's text) that is being loaded.
   * Another file with the same ID never relaxes it. */
  bind(id: string, file: string | null): void {
    this.files.set(id, intersectNetwork(this.files.get(id), readNetworkFile(file)))
  }

  /** Before the owner starts the workspace of an agent that may not be loaded:
   * take over the limit in its file. `limited`: the workspace was made under one. */
  async learn(id: string, limited: boolean): Promise<void> {
    if (this.files.has(id) || this.atStart(id)) return
    const { files, unreadable } = await this.unloaded()
    const found = files.filter(file => file.id === id)
    for (const { text } of found) this.bind(id, text)
    if (!found.length && (unreadable || limited)) {
      throw new Error('The agent’s network limit is unknown, because its file was not found or could not be read. Open the agent, then try again.')
    }
  }

  /** The limit in force of every agent, loaded or not. */
  async all(): Promise<(id: string) => NetworkRule | undefined> {
    const { files } = await this.unloaded()
    const rules = new Map<string, NetworkRule | undefined>()
    for (const { id, text } of files) rules.set(id, intersectNetwork(rules.get(id), this.peek(id, text).active))
    return id => this.get(id) ?? rules.get(id)
  }

  /** The rules of an agent that need not be loaded. Changes nothing. */
  peek(id: string, file: string | null): { active?: NetworkRule; inherited?: NetworkRule } {
    const inherited = this.files.get(id) ?? readNetworkFile(file)
    return { active: effectiveNetwork(this.atStart(id), inherited), inherited }
  }

  /** The limit a clone or a child of this agent starts with: what is in force,
   * and what the owner has saved since. */
  forCopy(id: string, file: string | null): NetworkRule | undefined {
    const { active, inherited } = this.peek(id, file)
    return intersectNetwork(active, effectiveNetwork(this.saved(id), inherited))
  }

  /** The rule in force, or undefined for an agent without a limit. */
  get(id: string): NetworkRule | undefined {
    return effectiveNetwork(this.atStart(id), this.files.get(id))
  }

  /** Why the agent may not do this, or null. */
  refusal(id: string, action: keyof typeof REFUSED): string | null {
    const rule = this.get(id)
    return rule ? `This agent has a network limit (${networkLabel(rule)}), so it cannot ${REFUSED[action]}. Its owner can change the limit in Settings → Compute → Agents.` : null
  }

  /** Why the agent may not make this change to its own config, or null. */
  configRefusal(id: string, before: Routes, after: Routes): string | null {
    if (!this.get(id)) return null
    if (JSON.stringify(before.adapters) !== JSON.stringify(after.adapters)) return this.refusal(id, 'channels')
    return this.paramsRefusal(id, before, after)
  }

  /** Why the agent may not send these parameters with a model request, or null.
   * `asked` is anything that can hold them. Those in its config stay allowed. */
  paramsRefusal(id: string, config: object, asked: object): string | null {
    if (!this.get(id)) return null
    const known = rawParams(config)
    return rawParams(asked).every(params => known.includes(params)) ? null : this.refusal(id, 'modelParams')
  }

  /** Why the owner is asked before this change to the agent's own config, or null. */
  publicQuestion(id: string, before: Messaging, after: Messaging): string | null {
    return this.get(id) && after.messaging?.visibility === 'public' && before.messaging?.visibility !== 'public'
      ? 'This agent has a network limit, so its owner must allow it to be public.' : null
  }

  /** Why the agent may not store a value for this purpose in its identity, or null. */
  identityRefusal(id: string, purpose: string): string | null {
    if (purpose.startsWith('adapter:')) return this.refusal(id, 'channels')
    return purpose.startsWith('provider:') ? this.refusal(id, 'modelSignIn') : null
  }

  /** Why the agent may not create a child with these settings and identity
   * purposes, or null. What the owner's own template connects is not among them. */
  childRefusal(id: string, chosen: Routes[], purposes: string[]): string | null {
    const routes = purposes.some(p => /^(?:adapter|provider):/.test(p))
      || chosen.some(c => Object.keys({ ...c.adapters, ...c.providers }).length || rawParams(c).length)
    return routes ? this.refusal(id, 'childRoutes') : null
  }

  /** Why this media may not go into a model request, or null. A provider, or
   * its SDK here, opens an address in any of these fields, also behind a data
   * URL's comma. Inline data has no colon of its own. */
  mediaRefusal(id: string, { image_url, video_url, input_audio }: ContentBlock): string | null {
    if (!this.get(id)) return null
    const guard = this.egressGuard(id, {})
    for (const source of [image_url?.url, video_url?.url, input_audio?.data]) {
      if (!source || /^(?:data:[^:]*|[\w+/=\s-]*)$/i.test(source)) continue
      try {
        const refusal = limitRefusal(new URL(source), guard, 'https:')
        if (refusal) return refusal
      } catch { return 'This is not an address.' }
    }
    return null
  }

  /** The guard for a connection this runtime opens for the agent. `open` is
   * the guard without a limit. An unknown agent reaches nothing. */
  egressGuard(id: string | undefined, open: FetchGuardOptions): FetchGuardOptions {
    const rule: NetworkRule | undefined = id ? this.get(id) : { mode: 'offline' }
    return rule ? { allowsSite: host => rule.mode === 'allowlist' && matchesDomain(host, rule.domains) } : open
  }

  /** fetch for an address that nothing else checks: plain without a limit. */
  fetchFor(id: string | undefined): typeof fetch {
    const guard = this.egressGuard(id, {})
    return guard.allowsSite ? pinnedFetch(guard) : fetch
  }
}
