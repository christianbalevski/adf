// The review of an agent file as text, for the terminal app and `adf review`.

import type { AgentConfigSummary, ReviewComputeTarget } from '../types/ipc.types'
import { summarizeNetwork } from './agent-network'
import { authorizedCodeLines, LIMITED_ACCESS, limitedAccessChoice, NOTHING_TO_LIMIT, OLDER_RUNTIME_TEXT, TERMINAL_LIMITED_ACCESS_NOTE } from './limited-access'
import { hostCommands, mcpServerNote } from './review-mcp'
import { claimLines, shownSummary } from './review-text'

interface Reviewed { reviewed?: boolean; summary: AgentConfigSummary }

/** A target of the review as lines. Text from the file is quoted, so it cannot pass for ADF's own wording. */
export function computeTargetText(target: ReviewComputeTarget): string[] {
  const note = target.shortenedFrom ? ` (shortened, ${target.shortenedFrom} characters)` : ''
  return [
    `${target.nameFromFile ? JSON.stringify(target.name) : target.name}: ${target.detail}${target.folder === undefined ? note : ''}`,
    ...(target.folder === undefined ? [] : [`  folder in the file: ${JSON.stringify(target.folder)}${note}`]),
  ]
}

/** What the file starts, or asks to start, on this computer, one line each and whole: the dialogs scroll. The texts are quoted, as in computeTargetText. */
export function hostCommandTexts(summary: AgentConfigSummary): string[] {
  return hostCommands(summary, true).flatMap(c => [c, ...c.facts.map(f => ({ ...f, label: `  ${f.label}` }))]).map(c => `${c.label}: ${JSON.stringify(c.text)}`)
}

/** An accepted agent without a claim to offer may be the owner's, from before a change of the owner identity. */
function foreignOwner({ reviewed, summary }: Reviewed): string {
  if (!reviewed || summary.claim?.changes.length !== 0) return 'someone else’s'
  return summary.identity.fileOwnerDid ? 'another DID than your current one' : 'not recorded in the file'
}

/** The review summary as short lines: what the agent can do on this machine. */
export function reviewLines(info: Reviewed, allFiles = false): string[] {
  const s = shownSummary(info.summary)
  const lines: string[] = []
  lines.push(s.description ? `${s.name}: ${s.description}` : s.name)
  const owner = s.identity?.scenario === 'mine' || s.identity?.scenario === 'recognized'
    ? 'yours'
    : s.identity?.scenario === 'foreign' ? foreignOwner(info) : 'no owner (unclaimed)'
  lines.push(`Owner: ${owner}${s.identity?.needsClaim && !info.reviewed ? '; accepting claims it for you' : ''}`, ...(info.reviewed ? [] : claimLines(s.identity)))
  lines.push(`Autostart: ${s.autostart ? 'yes, loads at every daemon start' : 'no'}`)
  if (s.computeTargets?.length) for (const t of s.computeTargets) lines.push(...computeTargetText(t).map((text, i) => i === 0 ? `Compute: ${text}` : text))
  else if (s.computeTargets) lines.push('Compute: no target')
  else lines.push(`Compute: ${s.computeTier === 'host' ? 'host access (runs commands on this machine)' : s.computeTier === 'isolated' ? 'isolated container' : 'shared sandbox'}`)
  const notable = s.tools.filter(t => t.enabled && t.notable).map(t => t.name)
  if (notable.length) lines.push(`Powerful tools on: ${notable.join(', ')}`)
  if (s.codeExecution) lines.push('Runs code (sys_code / lambdas)')
  lines.push(...authorizedCodeLines(info.summary.authorizedFiles, allFiles))
  if (s.mcpServers.length) lines.push(`MCP servers: ${s.mcpServers.map(m => `${m.npmPackage || m.pypiPackage || m.name} (${mcpServerNote(m)})`).join(', ')}`)
  lines.push(...hostCommandTexts(s).map(text => `Program for this computer: ${text}`))
  if (s.network.limit) lines.push(`Network limit: ${summarizeNetwork(s.network.limit)}`)
  if (s.network.adapters.length) lines.push(`Channels: ${s.network.adapters.join(', ')}`)
  if (s.network.serving) lines.push(`Serves ${s.network.serving.routeCount} API route${s.network.serving.routeCount === 1 ? '' : 's'}`)
  if (s.network.wsConnections.length) lines.push(`WebSocket connections: ${s.network.wsConnections.map(w => w.url).join(', ')}`)
  const triggers = s.triggers.filter(t => t.enabled).map(t => t.type)
  if (triggers.length) lines.push(`Triggers: ${triggers.join(', ')}`)
  return lines
}

/** What limited access would change, what it leaves, and what it is; or that the daemon does not know it. */
export function limitedAccessLines(info: Reviewed): string[] {
  const choice = limitedAccessChoice(info.summary)
  if (!choice) return [OLDER_RUNTIME_TEXT]
  if (choice.changes.length === 0) return [`${LIMITED_ACCESS}: ${NOTHING_TO_LIMIT}`, ...choice.remaining]
  return [`${LIMITED_ACCESS} changes:`, ...choice.changes.map(change => `- ${change}`), ...choice.remaining, TERMINAL_LIMITED_ACCESS_NOTE]
}
