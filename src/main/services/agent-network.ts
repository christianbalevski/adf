import type { FetchGuardOptions } from '../utils/ssrf-guard'
import { pinnedFetch } from '../utils/guarded-fetch'
import { effectiveNetwork, networkLabel, type NetworkRule, type NetworkSetting } from '../../shared/utils/agent-network'
import { intersectNetwork, parseNetwork, readNetworkFile } from './network-rules'

/** What a network limit takes away, whichever sites it allows. Completes "This agent has a network limit, so it cannot …". */
const REFUSED = {
  hostPackages: 'install packages on this computer',
  remoteMcp: 'use MCP servers at a URL, on this computer or in the shared container. Local programs run in its own workspace',
  mcpSignIn: 'sign in to an MCP server on this computer',
  streamBindings: 'open stream bindings',
  channels: 'change its channels or their sign-in',
  childRoutes: 'choose the channels or model providers of a new agent',
} as const

/** What the owner saved for an agent. A broken entry never means no limit. */
function savedNetwork(value: unknown): NetworkSetting {
  if ((value as { mode?: unknown } | null)?.mode === 'unlimited') return { mode: 'unlimited' }
  try { return parseNetwork(value) } catch { return { mode: 'offline' } }
}

/**
 * The network limits of this runtime's agents: the owner's settings as they
 * were at startup, and the rule each loaded agent file carries. One object is
 * made at startup and passed to everything that opens a connection or starts
 * a program for an agent. Everything else asks it; nothing else keeps a rule.
 */
export class AgentNetworks {
  private readonly saved = new Map<string, NetworkSetting>()
  private readonly files = new Map<string, NetworkRule>()
  private readonly unreadable: boolean

  /** `compute` is the runtime's compute settings. */
  constructor(compute?: unknown) {
    const rules = (compute as { networks?: unknown } | null | undefined)?.networks
    this.unreadable = rules !== undefined && (!rules || typeof rules !== 'object' || Array.isArray(rules))
    if (rules && !this.unreadable) for (const [id, rule] of Object.entries(rules)) this.saved.set(id, savedNetwork(rule))
  }

  /** What the owner saved for this agent. */
  setting(id: string): NetworkSetting | undefined {
    return this.unreadable ? { mode: 'offline' } : this.saved.get(id)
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
    return { active: effectiveNetwork(this.setting(id), inherited), inherited }
  }

  /** The rule in force, or undefined for an agent without a limit. */
  get(id: string): NetworkRule | undefined {
    return effectiveNetwork(this.setting(id), this.files.get(id))
  }

  /** Why the agent may not do this, or null. */
  refusal(id: string, action: keyof typeof REFUSED): string | null {
    const rule = this.get(id)
    return rule ? `This agent has a network limit (${networkLabel(rule)}), so it cannot ${REFUSED[action]}. Its owner can change the limit in Settings → Compute → Agents.` : null
  }

  /** The guard for a connection this runtime opens for the agent. `open` is
   * the guard without a limit. An unknown agent reaches nothing. */
  egressGuard(id: string | undefined, open: FetchGuardOptions): FetchGuardOptions {
    if (!id) return { allowedDomains: [] }
    const rule = this.get(id)
    return rule ? { allowedDomains: rule.mode === 'offline' ? [] : rule.domains } : open
  }

  /** fetch for an address that nothing else checks: plain without a limit. */
  fetchFor(id: string | undefined): typeof fetch {
    const guard = this.egressGuard(id, {})
    return guard.allowedDomains ? pinnedFetch(guard) : fetch
  }
}
