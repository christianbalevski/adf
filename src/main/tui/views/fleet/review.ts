// The review of an agent file as text, for the terminal app and `adf review`.
// No React, no store.

import type { ReviewInfo } from '../../api/types'
import { computeTargetText, hostCommandTexts } from '../../templates/model'
import { cjs } from '../../interop'
import * as reviewMcpNs from '../../../../shared/utils/review-mcp'
import * as reviewTextNs from '../../../../shared/utils/review-text'
import * as agentNetworkNs from '../../../../shared/utils/agent-network'
import * as limitedAccessNs from '../../../../shared/utils/limited-access'

const { mcpServerNote } = cjs(reviewMcpNs)
const { summarizeNetwork } = cjs(agentNetworkNs)
const { claimLines, shownSummary } = cjs(reviewTextNs)
const { authorizedCodeLines, LIMITED_ACCESS, LIMITED_ACCESS_NOTE, limitedAccessChoice, NOTHING_TO_LIMIT } = cjs(limitedAccessNs)

/** The review summary as short lines: what the agent can do on this machine. */
export function reviewLines(info: ReviewInfo): string[] {
  const s = shownSummary(info.summary)
  const lines: string[] = []
  lines.push(s.description ? `${s.name}: ${s.description}` : s.name)
  const owner = s.identity?.scenario === 'mine' || s.identity?.scenario === 'recognized'
    ? 'yours'
    : s.identity?.scenario === 'foreign' ? 'someone else’s' : 'no owner (unclaimed)'
  lines.push(`Owner: ${owner}${s.identity?.needsClaim ? '; accepting claims it for you' : ''}`, ...claimLines(s.identity))
  lines.push(`Autostart: ${s.autostart ? 'yes, loads at every daemon start' : 'no'}`)
  if (s.computeTargets?.length) for (const t of s.computeTargets) lines.push(...computeTargetText(t).map((text, i) => i === 0 ? `Compute: ${text}` : text))
  else if (s.computeTargets) lines.push('Compute: no target')
  else lines.push(`Compute: ${s.computeTier === 'host' ? 'host access (runs commands on this machine)' : s.computeTier === 'isolated' ? 'isolated container' : 'shared sandbox'}`)
  const notable = s.tools.filter(t => t.enabled && t.notable).map(t => t.name)
  if (notable.length) lines.push(`Powerful tools on: ${notable.join(', ')}`)
  if (s.codeExecution) lines.push('Runs code (sys_code / lambdas)')
  lines.push(...authorizedCodeLines(info.summary.authorizedFiles))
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

/** What limited access would change, and what it is; none from a daemon that does not know it. */
export function limitedAccessLines(info: ReviewInfo): string[] {
  const choice = limitedAccessChoice(info.summary)
  if (!choice) return []
  if (choice.changes.length === 0) return [`${LIMITED_ACCESS}: ${NOTHING_TO_LIMIT}`]
  return [`${LIMITED_ACCESS} changes:`, ...choice.changes.map(change => `- ${change}`), LIMITED_ACCESS_NOTE]
}

export const LIMIT_ACCESS_OVERLAY = 'fleet.limit-access'

export interface LimitAccessOverlayProps {
  name: string
  changes: string[]
  /** It runs: it stops first. */
  stops: boolean
  onResolve: (confirmed: boolean) => void
}

export const REVIEW_OVERLAY = 'fleet.review'

export interface ReviewOverlayProps {
  filePath: string
  info: ReviewInfo
  notice?: string
  /** What the owner chose; null when they declined. */
  onResolve: (choice: { limitAccess: boolean } | null) => void
}
