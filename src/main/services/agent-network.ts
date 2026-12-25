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

type Model = { params?: unknown; provider_params?: unknown }
/** The parts of an agent's config that decide where its data can go. */
type Routes = { adapters?: object; providers?: object; model?: Model; loops?: { model?: Model }[] }

/** Raw parameters for model requests, as text. They reach the provider as they are, and can make it open an address. */
function rawParams({ model, loops }: Routes): string[] {
  return [model, ...(loops ?? []).map(loop => loop.model)].flatMap(m => [m?.params, m?.provider_params])
    .filter(params => params && Object.keys(params).length).map(params => JSON.stringify(params))
}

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
  private readonly files = new Map<string, NetworkRule>()

  /** `compute` reads the runtime's compute settings as they are now. */
  constructor(private readonly compute: () => unknown = () => undefined) {
    this.atStart = ownerLimits(compute())
  }

  /** What the owner has saved for this agent by now. It applies after a restart. */
  saved(id: string): NetworkSetting | undefined {
    return ownerLimits(this.compute())(id)
  }

  /** Take over the rule in a file (NETWORK_FILE's text) that is being loaded.
   * Another file with the same ID never relaxes it. */
  bind(id: string, file: string | null): void {
    const rule = intersectNetwork(this.files.get(id), readNetworkFile(file))
    if (rule) this.files.set(id, rule)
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
    const known = rawParams(before)
    return rawParams(after).every(params => known.includes(params)) ? null : this.refusal(id, 'modelParams')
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
