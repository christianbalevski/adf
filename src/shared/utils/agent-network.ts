// The owner's network limit for an agent: its types and the words every client
// uses for it. The daemon reads and checks the lists (services/network-rules.ts).

/** Owner data. It travels in the agent file's own files, like a template's other
 * files, and never becomes an agent config key or a tool parameter. */
export const NETWORK_FILE = 'adf/network-policy.json'

/** A limit. No rule at all means no limit. `unreadable`: nobody chose Offline, the saved limit is broken. */
export type NetworkRule = { mode: 'offline'; unreadable?: true } | { mode: 'allowlist'; domains: string[] }
/** What the owner set for one agent. It replaces the limit in the agent's file; `unlimited` lifts it. */
export type NetworkSetting = NetworkRule | { mode: 'unlimited' }
export type NetworkRules = Record<string, NetworkSetting>
/** `inherit` removes the setting, so the limit in the agent's file applies again. */
export type NetworkEdit = NetworkSetting | { mode: 'inherit' }

export const NETWORK_LABELS = { unlimited: 'No limit', allowlist: 'Allowed sites', offline: 'Offline', inherit: 'From the agent file' } as const

export function networkLabel(rule?: NetworkEdit): string {
  return NETWORK_LABELS[rule?.mode ?? 'unlimited']
}

export function describeNetwork(rule?: NetworkEdit, sites = (all: string[]) => all.join(', ')): string {
  return networkLabel(rule) + (rule?.mode === 'allowlist' ? ': ' + sites(rule.domains)
    : rule?.mode === 'offline' && rule.unreadable ? ', because the limit could not be read' : '')
}

/** What an agent is told when its limit refuses something. `what` completes "it cannot". */
export function networkRefusal(what: string, rule?: NetworkRule): string {
  return `This agent has a network limit${rule ? ` (${networkLabel(rule)})` : ''}, so it cannot ${what}. Its owner can change the limit in Settings → Compute → Agents.`
}

/** The first ten and how many more. */
export const someSites = (sites: string[]): string => sites.slice(0, 10).join(', ') + (sites.length > 10 ? ` and ${sites.length - 10} more` : '')

/** describeNetwork for a review, a question or a list. A list can have a thousand sites; adf compute network AGENT shows them all. */
export function summarizeNetwork(rule?: NetworkEdit): string {
  return describeNetwork(rule, someSites)
}

/** What a limit leaves open. Clients show it where the owner sets one. */
export const NETWORK_LIMIT_NOTE = 'A limit does not cover your channels (email can go to any address), your model providers (they may open web addresses they are sent), '
  + 'visitors of the agent’s pages, or other agents in this runtime. If many customers share an allowed site, data can reach any of them.'

/** The limit that applies: the owner's setting, else the one in the agent's file. */
export function effectiveNetwork(setting?: NetworkEdit, file?: NetworkRule): NetworkRule | undefined {
  if (!setting || setting.mode === 'inherit') return file
  return setting.mode === 'unlimited' ? undefined : setting
}

/** The sites in a text field or a command argument. */
export function networkSites(text: string): string[] {
  return text.split(/[,\s]+/).filter(Boolean)
}

/** What `who` can do after a change that it cannot do now, for the owner to confirm. '' when nothing. */
export function networkGain(who: string, before?: NetworkRule, after?: NetworkRule, host = false): string {
  if (!before || after?.mode === 'offline') return ''
  if (!after) {
    return `${who} will have no network limit. This opens any address that this runtime allows, MCP servers at a URL, packages on this computer, `
      + `channels of its own choice and its saved compute targets${host ? ', including the host' : ''}.`
  }
  const known = before.mode === 'allowlist' ? before.domains : []
  const sites = after.domains.filter(site => !known.includes(site))
  return sites.length ? `${who} will be able to open ${someSites(sites)}.` : ''
}
