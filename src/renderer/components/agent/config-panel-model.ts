/**
 * Pure helpers behind the agent Config panel: the permission vocabulary,
 * tool-group gates, the tool filter, the approval-removal undo, MCP status
 * labels, the save status line and the Timers notice. No React, no store.
 */

import { needsApprovalLabel } from '../../../shared/utils/approval-text'
import type { AgentConfig, McpServerStatus, TriggersConfigV3 } from '../../../shared/types/adf-v02.types'
import { toolIsRestricted, withMcpServerRestricted } from '../../../shared/utils/tool-declarations'

// ---------------------------------------------------------------------------
// Permission vocabulary. Labels and tooltips only: the config keys stay
// `restricted` (tools, MCP tools), `locked` / `locked_fields`, and
// `restricted_methods` / table `authorized` / `require_middleware_authorization`.
// ---------------------------------------------------------------------------

export type PermissionKind = 'approval' | 'locked' | 'restricted' | 'visible'

/** Owner-chosen label for the approval gate (kept as given). */
export const PERMISSION_LABELS: Record<PermissionKind, string> = {
  approval: 'Needs approval',
  locked: 'Locked',
  restricted: 'Restricted',
  visible: 'Visible',
}

export const PERMISSION_TIPS: Record<PermissionKind, string> = {
  approval: 'Needs approval: an agent call waits for human approval; authorized code calls it directly.',
  locked: "Locked: protected from the agent's own config edits.",
  restricted: 'Restricted: only authorized code can call it.',
  visible: 'Visible: shown in the active LLM tool list.',
}

/** Restricted, worded for the two cases that are not a call. */
export const RESTRICTED_TABLE_TIP = 'Restricted: only authorized code can write to it.'
export const RESTRICTED_MIDDLEWARE_TIP = 'Restricted: only middleware from authorized files runs.'

/** Table protection labels; the stored value `authorized` reads as Restricted. */
export function tableProtectionLabel(level: string): string {
  if (level === 'none') return 'No protection'
  if (level === 'append_only') return 'Append-only'
  if (level === 'authorized') return PERMISSION_LABELS.restricted
  return level
}

// ---------------------------------------------------------------------------
// Tool groups switched off by something outside the Tools section.
// ---------------------------------------------------------------------------

/**
 * Tools the executor drops while Receive messages is off (agent-executor.ts
 * MSG_TOOLS). They stay in the list, shown as stored and not editable.
 */
export const RECEIVE_GATED_TOOLS: ReadonlySet<string> = new Set(['msg_send', 'agent_discover', 'msg_list', 'msg_read', 'msg_update'])

export interface ToolRowGate {
  /** Tooltip on the row's warning icon: one short phrase. */
  tip: string
  /** Config section title the icon jumps to (pendingConfigSection). */
  section: string
}

/**
 * A tool row set from another section: shown as stored, not editable here.
 * Receive messages off drops the messaging tools at runtime; the Inbox group
 * follows the Messaging section's Inbox mode switch, which rewrites its flags.
 * The On inbox message trigger never gates anything here: it only decides
 * whether the agent wakes on a message, and an agent that sends but never
 * wakes on its inbox is a valid setup (owner decision).
 */
export function toolRowGate(toolName: string, groupLabel: string, config: Pick<AgentConfig, 'messaging'>): ToolRowGate | null {
  if (RECEIVE_GATED_TOOLS.has(toolName) && config.messaging?.receive !== true) {
    return { tip: 'Off: Receive messages is off', section: 'Messaging' }
  }
  if (groupLabel === 'Inbox' && config.messaging?.inbox_mode !== true) {
    return { tip: 'Set by Inbox mode', section: 'Messaging' }
  }
  return null
}

/** Tooltip for `ask` while the agent is autonomous. */
export const ASK_AUTONOMOUS_TIP = 'Autonomous: ask pauses the agent for your input'

// ---------------------------------------------------------------------------
// Tool filter.
// ---------------------------------------------------------------------------

/** Case-insensitive substring match on the tool name or its group label. */
export function toolMatchesFilter(toolName: string, groupLabel: string, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  return toolName.toLowerCase().includes(q) || groupLabel.toLowerCase().includes(q)
}

// ---------------------------------------------------------------------------
// Approval-removal undo.
// ---------------------------------------------------------------------------

type Approvals = Pick<AgentConfig, 'tools' | 'mcp'>

export interface RemovedApproval {
  /** Tools whose calls needed approval and do not any more. */
  count: number
  /** The flags that were cleared: of tools, and of MCP servers. */
  tools: string[]
  servers: string[]
}

export function approvalRemoved(before: Approvals, after: Approvals): RemovedApproval | null {
  const cleared = <T extends { name: string; restricted?: boolean }>(old: T[] = [], now: T[] = []) => {
    const was = new Set(old.filter((e) => e.restricted).map((e) => e.name))
    return now.filter((e) => was.has(e.name) && !e.restricted).map((e) => e.name)
  }
  const tools = cleared(before.tools, after.tools)
  const servers = cleared(before.mcp?.servers, after.mcp?.servers)
  if (tools.length + servers.length === 0) return null
  return { count: after.tools.filter((t) => toolIsRestricted(t.name, before) && !toolIsRestricted(t.name, after)).length, tools, servers }
}

/** Put the approval gate back; every other field is left as it is now. */
export function restoreApproval<C extends Approvals>(config: C, { tools, servers }: RemovedApproval): C {
  const set = new Set(tools)
  return servers.reduce((next, name) => withMcpServerRestricted(next, name, true), {
    ...config, tools: config.tools.map((t) => (set.has(t.name) && !t.restricted ? { ...t, restricted: true } : t)),
  })
}

export function approvalRemovedMessage(count: number): string {
  return `Approval removed from ${count === 0 ? 'the server' : `${count} tool${count === 1 ? '' : 's'}`}`
}

// ---------------------------------------------------------------------------
// MCP server status.
// ---------------------------------------------------------------------------

export type McpStatusTone = 'ok' | 'pending' | 'failed' | 'idle'

export function mcpStatusView(status: McpServerStatus | undefined, error?: string): { label: string; tone: McpStatusTone } | null {
  switch (status) {
    case 'connected': return { label: 'Connected', tone: 'ok' }
    case 'connecting': return { label: 'Connecting', tone: 'pending' }
    case 'installing': return { label: 'Installing', tone: 'pending' }
    case 'needs_sign_in': return { label: 'Sign-in', tone: 'pending' }
    case 'needs_approval': return { label: needsApprovalLabel(error), tone: 'pending' }
    case 'needs_compute': return { label: 'Compute unavailable', tone: 'pending' }
    case 'error': return { label: 'Failed', tone: 'failed' }
    case 'stopped': return { label: 'Idle', tone: 'idle' }
    default: return null
  }
}

// ---------------------------------------------------------------------------
// Save status line.
// ---------------------------------------------------------------------------

export type ConfigSaveStatus =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'saved' }
  | { kind: 'error'; error: string }

export function saveStatusText(status: ConfigSaveStatus): string {
  switch (status.kind) {
    case 'saving': return 'Saving…'
    case 'saved': return 'Saved'
    case 'error': return `Not saved: ${status.error}`
    default: return ''
  }
}

/** The reason a refused or failed save shows. */
export function saveFailureReason(answer: unknown): string {
  if (typeof answer === 'string' && answer) return answer
  const error = (answer as { error?: unknown } | null | undefined)?.error
  return typeof error === 'string' && error ? error : 'The save was refused'
}

// ---------------------------------------------------------------------------
// Timers.
// ---------------------------------------------------------------------------

/** True when the on_timer trigger is off, so no timer fires (trigger-evaluator gate). */
export function timersBlocked(config: Pick<AgentConfig, 'triggers'> | null | undefined): boolean {
  if (!config) return false
  return !(config.triggers as TriggersConfigV3 | undefined)?.on_timer?.enabled
}
