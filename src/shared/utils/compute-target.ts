/**
 * Compute target resolution — shared by compute_exec and fs_transfer.
 *
 * Determines which compute environment a tool invocation should target
 * (isolated container, shared container, configured external target, or host) based on agent
 * capabilities and an optional explicit target parameter.
 */

import type { NetworkRule } from './agent-network'
import type { ExecutionTarget } from '../types/compute.types'
import { registeredEndpoint, registeredName } from './compute-targets'

export type ComputeTarget = string

export interface ComputeCapabilities {
  network?: NetworkRule
  /** Agent has an isolated container (compute.enabled && podman available) */
  hasIsolated: boolean
  /** Shared container is available (podman available) */
  hasShared: boolean
  /** Host execution is allowed (compute.host_access) */
  hasHost: boolean
  /** Trusted external targets keyed by their safe agent-facing aliases. */
  externalTargets?: Record<string, ExecutionTarget>
  /** Exact target aliases this agent may use. Undefined preserves legacy built-in behavior. */
  allowedTargets?: ComputeTarget[]
  /** `allowedTargets` comes from the older compute.target, which names one target. */
  legacyTarget?: boolean
  /** The caller's compute_exec declaration. fs_transfer asks for the same
   *  permission on external targets; unset, it asks the owner. */
  computeExec?: { enabled: boolean; restricted: boolean }
  /** Configured target used when compute_exec.target is omitted. */
  defaultTarget?: ComputeTarget
  /** Isolated container name (e.g. adf-{name}-{shortid}), set when hasIsolated */
  isolatedContainerName?: string
  /** Agent name, needed with agentId to bring the isolated container back
   *  when a compute_exec finds it absent or stopped. */
  agentName?: string
  agentFilePath?: string
  /** Agent-configured pip packages, installed on that same bring-up. */
  pipPackages?: string[]
  /** Isolated container has a visible display (:99) the user can watch (compute.browser !== false). */
  browserDisplay?: boolean
  /** Agent DID */
  agentId: string
  /**
   * Description of the host environment (OS + shell) to inject into the
   * agent-facing tool description. Only populated when BOTH the runtime's
   * host access setting AND the agent's compute.host_access are enabled —
   * otherwise host details must not leak into the agent's context.
   */
  hostInfo?: string
}

/**
 * Returns the ordered list of available targets (least → most privileged).
 */
export function availableTargets(caps: ComputeCapabilities): ComputeTarget[] {
  const builtIns: ComputeTarget[] = []
  if (caps.hasIsolated) builtIns.push('isolated')
  if (caps.hasShared) builtIns.push('shared')
  if (caps.hasHost) builtIns.push('host')

  // Legacy agents without an explicit allowlist retain their built-in target
  // behavior but never inherit newly registered external targets.
  if (caps.allowedTargets === undefined) return builtIns

  const available = new Set([
    ...builtIns,
    ...Object.keys(caps.externalTargets ?? {}).filter(alias => caps.hasHost || caps.externalTargets?.[alias].kind !== 'local-server'),
  ])
  return [...new Set(caps.allowedTargets)].filter(target => available.has(target))
}

/** Why `requested` cannot be used, with the names that can. */
export function unavailableTargetMessage(requested: ComputeTarget, caps: ComputeCapabilities, available: ComputeTarget[]): string {
  const registered = available.filter(name => registeredName(name) === requested)
  const missing = requested === 'isolated' || requested === 'shared'
    ? caps.legacyTarget
      ? `compute.target allows one target only. Replace it with compute.allowed_targets and include '${requested}'. Your principal has to approve that.`
      : `Add '${requested}' to compute.allowed_targets. Your principal has to approve that.`
    : registered.length > 0 ? `Use the full name: ${registered.map(name => `'${name}'`).join(' or ')}.`
      : 'No target with this name is assigned to you. Your principal assigns targets in Agent > Compute.'
  const hint =
    requested === 'isolated' && !caps.hasIsolated ? 'Set compute.enabled to true.' :
    requested === 'host' ? 'Ask your principal to allow the host in Agent > Compute.' :
    requested === 'shared' && !caps.hasShared ? 'Ensure Podman is running.' :
    missing
  return `Target '${requested}' is not available. ${hint} Available: ${available.join(', ')}.`
}

/** The same for the agent's owner, with the command that allows it. */
export function ownerUnavailableTargetMessage(requested: ComputeTarget, caps: ComputeCapabilities, available: ComputeTarget[]): string {
  const agent = `adf compute agent ${caps.agentId}`
  const external = externalTarget(requested, caps)
  const registered = available.filter(name => registeredName(name) === requested)
  // `targets=` replaces the list, so it repeats what the agent has.
  const current = (caps.allowedTargets ?? ['shared', ...availableTargets(caps)])
    .filter(name => name === 'isolated' || name === 'shared' || name === 'host' || externalTarget(name, caps))
  const fix =
    registered.length > 0 ? `Use the full name: ${registered.map(name => `'${name}'`).join(' or ')}.` :
    !caps.hasHost && (requested === 'host' || external?.kind === 'local-server')
      ? `Allow the host for this agent with: ${agent} host=on, and on this runtime with: adf compute settings hostAccessEnabled=on.` :
    requested === 'isolated' && !caps.hasIsolated
      ? `Give the agent a private workspace with: ${agent} workspace=private. It needs Podman, see: adf compute status.` :
    requested === 'shared' && !caps.hasShared ? 'Podman is not running, see: adf compute status.' :
    `Allow it with: ${agent} targets=${[...new Set([...current, requested])].join(',')}`
  return `This agent may not use the target '${requested}' now. It can use: ${available.join(', ')}. ${fix}`
}

/**
 * Resolve the effective target for a tool invocation.
 *
 * - If `requested` is provided, validates it against capabilities.
 * - If omitted, returns the least-privileged available target.
 * - Throws a descriptive error if no target is available or the
 *   requested target is not permitted.
 */
export function resolveTarget(
  requested: ComputeTarget | undefined,
  caps: ComputeCapabilities
): ComputeTarget {
  const available = availableTargets(caps)

  if (available.length === 0) {
    throw new Error('No compute environment available. Enable compute or configure MCP servers.')
  }

  if (requested) {
    if (!available.includes(requested)) throw new Error(unavailableTargetMessage(requested, caps, available))
    return requested
  }

  if (caps.defaultTarget) {
    if (!available.includes(caps.defaultTarget)) {
      throw new Error(`Configured compute target '${caps.defaultTarget}' is unavailable. Update Agent > Compute before running commands.`)
    }
    return caps.defaultTarget
  }

  // Default: least privileged (first in the ordered list)
  return available[0]
}

// What an owner reads in a question about a target.

const BUILT_IN_ENDPOINTS = new Set(['vfs', 'isolated', 'shared', 'host'])

/** The configured target behind a name; undefined for a built-in one. */
export function externalTarget(ep: string, caps: ComputeCapabilities): ExecutionTarget | undefined {
  if (BUILT_IN_ENDPOINTS.has(ep) || !caps.externalTargets) return undefined
  return Object.hasOwn(caps.externalTargets, ep) ? caps.externalTargets[ep] : undefined
}

const TARGET_KINDS: Record<ExecutionTarget['kind'], string> = {
  'local-container': 'local container', 'remote-container': 'remote container',
  'local-server': 'local server', 'remote-server': 'remote server', 'local-vm': 'local VM', 'remote-vm': 'remote VM',
}

/** A place as the owner knows it: never by a name the agent gave it. */
export function machine(ep: string, caps: ComputeCapabilities): string {
  const target = externalTarget(ep, caps)
  if (!target) {
    return { vfs: 'the agent\'s files', isolated: 'the agent\'s private workspace', shared: 'the shared container' }[ep] ?? 'the host workspace'
  }
  const id = registeredEndpoint(target.id)
  const owned = Object.values(caps.externalTargets ?? {}).find((t) => t.id === id) ?? target
  return describeEndpoint(owned)
}

/** An endpoint as the owner registered it. */
export function describeEndpoint(target: ExecutionTarget): string {
  return `${TARGET_KINDS[target.kind]} ${quotedShort(target.name, 80)}`
}

/** For the "Chosen by the agent" part of a question: the name it gave to a folder on an endpoint. */
export function registeredNote(ep: string, caps: ComputeCapabilities): string {
  const target = externalTarget(ep, caps)
  return target && registeredEndpoint(target.id) !== target.id ? `, the name ${quoted(ep)} for ${machine(ep, caps)}` : ''
}

/** Invisible, changes the layout, or looks like the quote that ends the text. */
const UNCLEAR = /(?! )[\p{C}\p{Z}“”„‟«»＂〝〞〟ʺˮ\u2033-\u2037❝❞🙶🙷🙸]/gu

/** In quotes that nothing inside can close, with every unclear character written out. */
export function quoted(text: string): string {
  return JSON.stringify(text).replace(UNCLEAR, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`)
}

/** `quoted`, without the middle of a text that takes more than `max` characters. The note is outside the quotes, so a text cannot fake it. */
export function quotedShort(text: string, max = 160): string {
  const whole = quoted(text)
  if (whole.length - 2 <= max) return whole
  const chars = Array.from(text.length > 2 * max ? text.slice(0, max) + text.slice(-max) : text)
  const take = (from: string[]): number => {
    let count = 0
    for (let room = (max - 1) / 2; count < from.length; count++) if ((room -= quoted(from[count]).length - 2) < 0) break
    return count
  }
  const head = take(chars)
  const tail = take([...chars].reverse())
  return `"${quoted(chars.slice(0, head).join('')).slice(1, -1)}…${quoted(chars.slice(chars.length - tail).join('')).slice(1, -1)}" (shortened, ${text.length} characters)`
}
