import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { resolveExecutionTargetAliases, targetRegistration } from '../../../shared/utils/compute-targets'
import { describeEndpoint, quoted, quotedShort } from '../../../shared/utils/compute-target'
import type { ExecutionTarget } from '../../../shared/types/compute.types'
import { privateWorkspace } from '../../../shared/utils/compute-policy'
import { UNSAFE_KEYS, findUnsafeKey } from '../../../shared/utils/unsafe-keys'
import { activePolicy } from '../../services/compute-policy'
import { AgentNetworks } from '../../services/agent-network'
import { parseLambdaRef } from '../../../shared/utils/agent-commands'
import { dedupeToolDeclarations, mcpServerIsRestricted, mcpServerOf } from '../../../shared/utils/tool-declarations'
import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { Tool } from '../tool.interface'
import type { AdfWorkspace } from '../../adf/adf-workspace'
import type { ToolResult, ToolProviderFormat } from '../../../shared/types/tool.types'
import { UPDATABLE_STATES, RESERVED_AGENT_PATH_SEGMENTS, DEFAULT_TOOLS, CODE_EXECUTION_DEFAULTS } from '../../../shared/types/adf-v02.types'
import type { AgentConfig, ComputeConfig, ToolDeclaration } from '../../../shared/types/adf-v02.types'
import { currentSourceOrUnknown } from '../../runtime/execution-context'
import { AgentConfigSchema } from '../../adf/adf-schema'
import { selectsProvider } from '../../providers/provider-selection'
import type { ModelNotInEffect } from '../../../shared/utils/model-not-in-effect'

// Fields agents can never modify, regardless of locks
const DENIED_PATHS = ['adf_version', 'id', 'metadata', 'locked_fields', 'providers'] as const
const DENIED_SET = new Set<string>(DENIED_PATHS)

/**
 * Guard-system toggles. Per project philosophy the agent may REQUEST any change
 * a human could make (HIL), but the switches that are approval-deciding or
 * self-blinding — the ones whose change would weaken the very mechanism that
 * gates the agent — are not agent-reachable at all: a hard error with no
 * ProtectionDenial, so there is no approval path and no one-time override.
 * Only those belong here. Dangerous-but-ordinary capability toggles (e.g.
 * security.allow_local_fetch, stream_bind.*) are instead default-disabled and
 * locked in code via DEFAULT_LOCKED_PATHS below — deniable-but-requestable, so
 * the owner grants a deliberate one-time override rather than being unreachable.
 * Everything else (code_execution.*, tools.*.enabled, limits.*) stays HIL-gated.
 */
const GUARD_PATHS = [
  'security',                                  // wholesale replacement of the guard block
  'security.require_middleware_authorization', // decides whether agent code needs authorization
  'security.middleware',                       // rewrites what the agent (and audit) sees
  'security.fetch_middleware'                  // rewrites what fetches return
] as const

/**
 * Dangerous-but-not-approval-deciding capability toggles that are locked in
 * CODE rather than per-agent stored data (contrast: `AGENT_DEFAULTS.locked_fields`,
 * which an owner can freely edit per agent). Locking these here means the
 * protection is uniform across existing agents (no data migration needed) and
 * brand-new agents alike, and it cannot be silently lost by an owner clicking
 * "Always Approve" on sys_update_config — that only persists restricted:false
 * on the TOOL, it has no bearing on this list.
 *
 * Unlike GUARD_PATHS, this is not a hard deny: it produces the normal
 * one-time-overridable `config_lock` ProtectionDenial, so an owner can still
 * grant a deliberate HIL override. The VALUE persists once set — the lock only
 * gates future toggles of it. The owner's own UI/IPC path to change config
 * bypasses agent locks entirely (locks constrain the agent, not the owner).
 */
const DEFAULT_LOCKED_PATHS = ['security.allow_local_fetch', 'stream_bind'] as const

/** True when `path` targets a guard toggle (exact match or a child of one). */
function isGuardPath(path: string, action: string): boolean {
  for (const guard of GUARD_PATHS) {
    if (path === guard) {
      // Bare "security" is only a guard write when the whole block is replaced.
      if (guard === 'security') { if (action === 'set') return true; continue }
      return true
    }
    if (guard !== 'security' && path.startsWith(guard + '.')) return true
  }
  return false
}

/**
 * Leaf names whose value is numeric. The previous guard included
 * `pathStr.includes('level') === false`, which is true for almost every path
 * and therefore coerced numeric-looking strings everywhere (e.g. a version
 * string "1.0" set on `description`). Coerce only where a number is expected.
 */
const NUMERIC_LEAF_NAMES = new Set([
  'temperature', 'top_p', 'level', 'port', 'chain_id', 'max_rows', 'max_events', 'index'
])
const NUMERIC_LEAF_SUFFIX =
  /(_ms|_bytes|_tokens|_chars|_count|_rows|_events|_turns|_threshold|_budget|_sec|_size|_runs|_port|_delay)$/

function expectsNumber(path: string): boolean {
  const leaf = path.split('.').pop() ?? ''
  return NUMERIC_LEAF_NAMES.has(leaf) || NUMERIC_LEAF_SUFFIX.test(leaf)
}

/** Config arrays whose elements are identified by `name`/`id` declarations. */
const DECLARATION_ARRAYS = new Set([
  'commands', 'tools', 'serving.api', 'ws_connections', 'stream_bindings', 'umbilical_taps', 'mcp.servers'
])

function declarationKey(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const obj = value as Record<string, unknown>
  if (typeof obj.name === 'string' && obj.name) return obj.name
  if (typeof obj.id === 'string' && obj.id) return obj.id
  return null
}

/** The targets a config opens. A built-in one may still be off, but the agent can turn compute on itself. */
function reachableTargets(c: ComputeConfig | undefined): string[] {
  const listed = c?.allowed_targets ?? (c?.target ? [c.target] : ['isolated', 'shared', ...(c?.host_access ? ['host'] : [])])
  return Array.isArray(listed) ? listed : []
}

/**
 * What a change of compute gives the agent that only the owner can give. It
 * compares the results, so it holds for parent replacements, array operations
 * and a removed list alike. A tool approval is not such a grant.
 */
function ownerGrants(before: ComputeConfig | undefined, after: ComputeConfig | undefined, endpoints: ExecutionTarget[]): OwnerGrants {
  // Exact IDs: a leftover registration does not carry its endpoint's grant.
  const had = new Set(reachableTargets(before))
  const host = !!after?.host_access && !before?.host_access
  const added = [...new Set(reachableTargets(after))]
    .filter(id => !had.has(id) && !had.has(targetRegistration(id)?.base ?? id) && !(host && id === 'host'))
  const registered = resolveExecutionTargetAliases(endpoints)
  const granted = added.map(id => ({ id, endpoint: registered.find(e => e.target.id === (targetRegistration(id)?.base ?? id)) }))
  // Nobody can judge an ID without an endpoint, and one that gets an endpoint later would be a grant already.
  const unknown = granted.filter(({ id, endpoint }) => !endpoint && !BUILT_IN_ORDER.includes(id)).map(({ id }) => id)
  if (unknown.length > 0) return { grants: [], refused: notRegistered(unknown) }
  const chosen = [...new Set(reachableTargets(after))].flatMap(id => {
    const registration = had.has(id) ? undefined : targetRegistration(id)
    const endpoint = registration && registered.find(e => e.target.id === registration.base)
    return endpoint ? [`the name ${quoted(registration.alias)} for the folder ${quoted(registration.workdir)} on ${describePlace(endpoint)}`] : []
  }).join(', ')
  // Outside a private workspace, MCP servers can run on the host (mcpOnHost).
  const policy = activePolicy()
  const leaves = privateWorkspace(before, policy) && !privateWorkspace(after, policy)
  // Name every part of the grant: approving it applies the whole change.
  const grants = [
    host && { target: 'compute.host_access', message: 'Only the owner can grant host access.',
      description: 'Allow commands and MCP servers on the runtime host' },
    added.length > 0 && { target: 'compute.allowed_targets', message: 'Only the owner can add a target, in Agent > Compute or by approving this call.',
      description: describeTargets(granted) },
    leaves && { target: 'compute.enabled', message: 'Only the owner can move this agent out of its private workspace. Set compute.enabled to true to keep it.',
      description: 'Leave the private workspace. MCP servers move to the shared container, or to the runtime host if its settings allow' },
  ].filter(grant => !!grant)
  if (grants.length === 0) return { grants, chosen }
  return { grants, chosen, request: createHash('sha256').update(JSON.stringify([grants, granted])).digest('hex') }
}

interface OwnerGrants {
  grants: Array<{ target: string; message: string; description: string }>
  /** Names and folders the agent gives to targets, with the endpoint of each. */
  chosen?: string
  /** Exactly these grants, with the endpoints as they are now: what a yes is for. */
  request?: string
  /** The change names something the owner cannot grant. Nobody is asked. */
  refused?: string
}

const BUILT_IN_ORDER = ['host', 'isolated', 'shared']

function notRegistered(ids: string[]): string {
  const named = ids.slice(0, 20).map(id => quotedShort(id, 60)).join(', ') + (ids.length > 20 ? ` and ${ids.length - 20} more` : '')
  return `Nothing was changed. No registered endpoint has ${ids.length > 1 ? 'these IDs' : 'this ID'}: ${named}. `
    + "Use 'isolated', 'shared', 'host' or the ID of an endpoint your principal registered in Settings > Compute."
}

/** A value the agent chose, for a question: as JSON when that is short and clear, else quoted and shortened. */
function shownValue(value: unknown): string {
  if (typeof value === 'string') return quotedShort(value)
  const json = JSON.stringify(value) ?? String(value)
  return json.length <= 160 && quoted(json) === JSON.stringify(json) ? json : quotedShort(json)
}

/** The question: every grant, then the lock, then what the agent wrote, which cannot push the rest out of sight. */
function grantQuestion({ grants, chosen }: OwnerGrants, lock?: string | null): string {
  return [...grants.map(g => g.description), ...(lock ? [lock] : [])].join('; ')
    + (chosen ? `. Chosen by the agent: ${chosen}` : '')
}

interface Endpoint { alias: string; target: ExecutionTarget }
/** The owner's name first, then the one agents use. */
const describePlace = ({ alias, target }: Endpoint) => `${describeEndpoint(target)} (${alias})`

/**
 * Names every target, the host first. A folder does not limit what the agent
 * can reach, so it is granted as its endpoint.
 */
function describeTargets(granted: Array<{ id: string; endpoint?: Endpoint }>): string {
  const names = [
    ...BUILT_IN_ORDER.filter(id => granted.some(g => g.id === id)).map(id => quoted(id) + (id === 'host' ? ' (commands and file transfers on the runtime host)' : '')),
    ...new Set(granted.flatMap(({ endpoint }) => endpoint ? [describePlace(endpoint)] : [])),
  ]
  return `Grant access to compute target${names.length > 1 ? 's' : ''} ${names.join(', ')}`
}

/** Restriction baseline for a tool: current declaration, else the built-in default. */
function effectiveToolRestrictions(config: AgentConfig, name: string): { restricted: boolean; locked: boolean } {
  const decl = config.tools?.find((t) => t.name === name) as ToolDeclaration | undefined
  const fallback = DEFAULT_TOOLS.find((t) => t.name === name)
  return {
    restricted: decl?.restricted ?? (mcpServerIsRestricted(name, config) || (fallback?.restricted ?? false)),
    locked: decl?.locked ?? false
  }
}

/**
 * `restricted` and `restricted_methods` belong to the owner, whatever path a
 * write takes to them. Compares the effective settings before and after a
 * change: a flag the new value leaves out is put back into `after`; a change
 * that clears one, or drops the entry that carries it, returns an error.
 * `removed` allows the entry to go: the owner approved that removal by name.
 */
function keepRestrictions(before: AgentConfig, after: AgentConfig, removed: boolean): { error?: string; kept: string[] } {
  const kept: string[] = []
  const lost = (field: string) => ({ error: `This change would remove '${field}', which only the owner can change.`, kept })

  const declared = dedupeToolDeclarations(before.tools ?? []).deduped
  const now = dedupeToolDeclarations(after.tools ?? []).deduped
  for (const tool of declared) {
    if (tool.restricted !== true || now.some((t) => t.name === tool.name)) continue
    // The tools of a server that is gone have nothing left to restrict.
    const orphan = tool.name.startsWith('mcp_') && !mcpServerOf(tool.name, after)
    if (!removed && !orphan) return lost(`tools.${tool.name}.restricted`)
  }
  for (const tool of now) {
    const old = declared.find((t) => t.name === tool.name)
    // An owner who cleared the flag on a declared tool may have left it out.
    const was = old ? old.restricted === true : effectiveToolRestrictions(before, tool.name).restricted
    if (!was || tool.restricted === true) continue
    if (tool.restricted === false) return lost(`tools.${tool.name}.restricted`)
    const i = after.tools.findIndex((t) => t.name === tool.name)
    after.tools[i] = { ...after.tools[i], restricted: true }
    kept.push(`tools.${tool.name}.restricted`)
  }

  for (const server of before.mcp?.servers ?? []) {
    if (server.restricted !== true) continue
    const servers = after.mcp?.servers ?? []
    const i = servers.findIndex((s) => s.name === server.name)
    if (i === -1) {
      if (removed) continue
      return lost(`mcp.servers.${server.name}.restricted`)
    }
    if (servers[i].restricted === true) continue
    if (servers[i].restricted === false) return lost(`mcp.servers.${server.name}.restricted`)
    servers[i] = { ...servers[i], restricted: true }
    kept.push(`mcp.servers.${server.name}.restricted`)
  }

  const methods = before.code_execution?.restricted_methods
  if (methods && !after.code_execution?.restricted_methods) {
    after.code_execution = { ...after.code_execution, restricted_methods: methods } as AgentConfig['code_execution']
    kept.push('code_execution.restricted_methods')
  }
  const held = after.code_execution?.restricted_methods ?? CODE_EXECUTION_DEFAULTS.restricted_methods ?? []
  if ((methods ?? CODE_EXECUTION_DEFAULTS.restricted_methods ?? []).some((m) => !held.includes(m))) {
    return lost('code_execution.restricted_methods')
  }
  return { kept }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object'
}

const withoutLock = (value: Record<string, unknown>) => ({ ...value, locked: undefined })

/**
 * The path of a `locked: true` item that `after` no longer holds unchanged, or
 * null. The per-element checks see only the element a path names; this also
 * covers an item inside a replaced parent. A copy that differs only in the
 * missing flag gets the flag back.
 */
function lostLock(before: unknown, after: unknown, path: string[] = []): string | null {
  if (!isObject(before)) return null
  if (before.locked === true && !Array.isArray(before)) {
    return isObject(after) && isDeepStrictEqual(withoutLock(before), withoutLock(after))
      ? ((after.locked = true), null) : path.join('.')
  }
  const used = new Set<unknown>()
  for (const [key, item] of Object.entries(before)) {
    let next = isObject(after) ? after[key] : undefined
    if (Array.isArray(before) && Array.isArray(after) && isObject(item)) {
      const name = declarationKey(item)
      next = item.locked === true
        ? after.find((el) => !used.has(el) && isObject(el) && isDeepStrictEqual(withoutLock(item), withoutLock(el)))
        : name ? after.find((el) => declarationKey(el) === name) : next
      used.add(next)
    }
    const lost = lostLock(item, next, [...path, declarationKey(item) ?? key])
    if (lost) return lost
  }
  return null
}

function cloneConfig(config: AgentConfig): AgentConfig {
  return JSON.parse(JSON.stringify(config)) as AgentConfig
}

/**
 * Restore `target` in place from `snapshot`, keeping the object identity the
 * workspace and its listeners already hold.
 */
function restoreConfig(target: AgentConfig, snapshot: AgentConfig): void {
  const t = target as unknown as Record<string, unknown>
  for (const key of Object.keys(t)) delete t[key]
  Object.assign(t, snapshot as unknown as Record<string, unknown>)
}

/**
 * Schema violations keyed by normalized location (array indices collapsed to
 * `#`), so an index shift from a `remove` is not mistaken for a new violation.
 */
function schemaIssueKeys(config: AgentConfig): Map<string, string> {
  const result = AgentConfigSchema.safeParse(config)
  const issues = new Map<string, string>()
  if (result.success) return issues
  for (const issue of result.error.issues) {
    const location = issue.path.map((seg) => (typeof seg === 'number' ? '#' : seg)).join('.')
    issues.set(`${location}|${issue.message}`, `${location || '(root)'}: ${issue.message}`)
  }
  return issues
}

const HINT = ' Use sys_get_config to inspect the current configuration.'

// True when a shared-file glob's first path segment is a reserved protocol
// mailbox (inbox/card/health) — those paths are served by the mesh protocol,
// so a matching shared file could never be reached.
function startsWithReservedSegment(pattern: string): boolean {
  const firstSegment = pattern.replace(/^\/+/, '').split('/')[0]
  return (RESERVED_AGENT_PATH_SEGMENTS as readonly string[]).includes(firstSegment)
}

const InputSchema = z.object({
  path: z.string().min(1)
    .describe(
      'Dot-path to the config field to update. ' +
      'For arrays of named objects, use the name directly (e.g. "tools.fs_read.enabled", "tools.sys_code.enabled"). ' +
      'Numeric indices still work but names are preferred. ' +
      'Examples: "description", "model.temperature", "state", "tools.sys_code.enabled", "tools.sys_code.visible", "triggers.on_chat.enabled".'
    ),
  value: z.unknown()
    .describe('The new value. Any valid JSON (string, number, boolean, object, array, null).'),
  action: z.enum(['set', 'append', 'remove']).optional()
    .describe('Operation: "set" (default) replaces the value at path, "append" pushes to an array, "remove" removes from an array by index.'),
  index: z.number().int().min(0).optional()
    .describe('Array index for action "remove".')
})

type Segment = string | number

/** A lock denial that a human may override via HIL approval. */
type LockViolation = { message: string; target: string; level: 'locked' | 'locked_fields' }

export class SysUpdateConfigTool implements Tool {
  constructor(private readonly networks: AgentNetworks) {}

  readonly name = 'sys_update_config'
  readonly description =
    'Update your operational configuration using a dot-path. ' +
    'Use action "append" to add to arrays, "remove" with index to delete from arrays. ' +
    'For arrays of named objects, use the name directly instead of a numeric index ' +
    '(e.g. "tools.fs_read.enabled" or "tools.fs_read.visible" instead of "tools.3.enabled"). ' +
    'Fields in locked_fields and items marked locked: true cannot be modified. ' +
    'Note: config changes rebuild the system prompt and invalidate the prompt cache. ' +
    'Changing "name" also renames your .adf file to match (applied when you stop). ' +
    'Use sys_get_config to inspect current config before making changes.'
  readonly inputSchema = InputSchema
  readonly category = 'self' as const

  /** The host's fan-out of a saved change. An error it returns (the new
   *  provider could not be built) goes into the result: the change is saved. */
  onConfigChanged?: (config: AgentConfig) => ModelNotInEffect | undefined | void
  /** The endpoints the owner registered on this runtime. Without it an agent can get none. */
  registeredEndpoints: () => ExecutionTarget[] = () => []

  async execute(input: unknown, workspace: AdfWorkspace): Promise<ToolResult> {
    const isAuthorized = (input as Record<string, unknown> | undefined)?._authorized === true
    /** `true` for a lock alone, or the grants the owner was asked about (OwnerGrants.request). */
    const override = (input as Record<string, unknown> | undefined)?._protection_override
    const isOverride = !!override

    // LLMs sometimes serialize nested objects as JSON strings — coerce them back
    if (input && typeof input === 'object') {
      const obj = input as Record<string, unknown>
      if (typeof obj.value === 'string') {
        // Try JSON parse first (handles objects, arrays, etc.)
        try {
          const parsed = JSON.parse(obj.value as string)
          if (typeof parsed === 'object' && parsed !== null) obj.value = parsed
        } catch { /* leave as-is */ }
        // Coerce string booleans
        if (obj.value === 'true') obj.value = true
        else if (obj.value === 'false') obj.value = false
        // Coerce numeric strings only where the target field is actually numeric
        else if (typeof obj.value === 'string' && /^-?\d+(\.\d+)?$/.test(obj.value)) {
          const pathStr = typeof obj.path === 'string' ? obj.path : ''
          if (expectsNumber(pathStr)) {
            obj.value = parseFloat(obj.value)
          }
        }
      }
    }

    const parsed = InputSchema.safeParse(input)
    if (!parsed.success) {
      return this.err(`Invalid input: ${parsed.error.issues.map(i => i.message).join('; ')}`)
    }

    try {
      const { path, value, index } = parsed.data
      const action = parsed.data.action ?? 'set'
      const segments = this.parsePath(path)

      // Before anything walks the path: these keys would write to a prototype
      // shared by every agent, past the locks and the rollback below.
      const unsafe = segments.map(String).find(seg => UNSAFE_KEYS.has(seg)) ?? findUnsafeKey(value)
      if (unsafe) return this.err(`'${unsafe}' cannot be used in a configuration path or value.`)

      if (!isAuthorized && segments[0] === 'commands' && segments[segments.length - 1] === 'locked' && value === true) {
        return this.err('Only the owner can lock a command.')
      }

      // Self-protection: reject paths that target lock or restriction properties
      for (const seg of segments) {
        if ((seg === 'locked' && !(isAuthorized && segments[0] === 'commands')) || seg === 'locked_fields') {
          return this.err('Cannot modify locking configuration.')
        }
        if (seg === 'restricted' || seg === 'restricted_methods') {
          return this.err('Cannot modify restriction configuration.')
        }
      }

      // Deny list
      if (DENIED_SET.has(String(segments[0]))) {
        return this.err(`'${segments[0]}' cannot be modified.`)
      }

      // Guard-system config is hard-denied: a plain error, no ProtectionDenial,
      // so there is no HIL approval or override path (see GUARD_PATHS).
      if (isGuardPath(path, action)) {
        return this.err(
          `'${path}' is a guard-system setting and cannot be changed by the agent. ` +
          'Ask your principal to change it in the app.'
        )
      }

      // Validate action params
      if (action === 'remove' && index === undefined) {
        return this.err('action "remove" requires index.')
      }

      const config = workspace.getAgentConfig()

      // Typo guard: a set/append may not invent a brand-new top-level branch.
      // Known schema keys and keys already present in the config are allowed.
      if (action !== 'remove') {
        const top = String(segments[0])
        const knownTopLevel = new Set([
          ...Object.keys(AgentConfigSchema.shape),
          ...Object.keys(config as unknown as Record<string, unknown>)
        ])
        if (!knownTopLevel.has(top)) {
          return this.err(`'${top}' is not a known configuration section.`)
        }
      }

      // Resolve name-based segments (e.g. "tools.fs_read" → "tools.3")
      const resolved = this.resolveNamedSegments(config, segments)
      if (typeof resolved === 'string') return this.err(resolved)

      // Ways out that no site list covers. Before the owner is asked: approving a lock does not lift a limit.
      let publicQuestion: string | null = null
      if (this.networks.get(config.id)) {
        const after = cloneConfig(config)
        if (!this.applyChange(after, resolved, value, action, index, true)) {
          const limited = this.networks.configRefusal(config.id, config, after)
          if (limited) return this.err(limited)
          publicQuestion = this.networks.publicQuestion(config.id, config, after)
        }
      }

      // Lock check. We compute it even for authorized/override callers so a
      // bypass of a REAL lock can be audited + marked below (No Secrets).
      let lockViolation = this.checkLocks(config, resolved) ?? (publicQuestion
        ? { message: publicQuestion, target: 'messaging.visibility', level: 'locked_fields' } : null)
      if (lockViolation && !isAuthorized && !isOverride) {
        const after = cloneConfig(config)
        // One approval covers the lock and the grant, so it names both.
        const given: OwnerGrants = segments[0] === 'compute' && !this.applyChange(after, resolved, value, action, index, true)
          ? ownerGrants(config.compute, after.compute, this.registeredEndpoints()) : { grants: [] }
        if (given.refused) return this.err(given.refused)
        return this.errProtected(lockViolation, grantQuestion(given, this.lockDescription(path, value, action)), given.request)
      }

      // Field-specific validation (uses original path for pattern matching)
      const valErr = this.validateField(resolved.join('.'), value, action, workspace)
      if (valErr) return this.err(valErr)

      // Declaration integrity: no shadowing duplicates, no self-de-restriction
      const declErr = this.checkDeclarationIntegrity(config, resolved, value, action, isAuthorized)
      if (declErr) return this.err(declErr)

      // Snapshot for the schema before/after comparison + rollback below
      const snapshot = cloneConfig(config)
      const issuesBefore = schemaIssueKeys(snapshot)

      // Apply the change
      const applyErr = this.applyChange(config, resolved, value, action, index, isOverride || isAuthorized)
      if (applyErr) return typeof applyErr === 'string'
        ? this.err(applyErr)
        : this.errProtected(applyErr, this.lockDescription(path, value, action))

      // Reject only violations this change INTRODUCED — a config that was
      // already invalid stays editable instead of becoming permanently frozen.
      const issuesAfter = schemaIssueKeys(config)
      const introduced = [...issuesAfter.keys()].filter((key) => !issuesBefore.has(key))
      if (introduced.length > 0 || issuesAfter.size > issuesBefore.size) {
        restoreConfig(config, snapshot)
        const detail = introduced.length > 0
          ? introduced.slice(0, 3).map((key) => issuesAfter.get(key)).join('; ')
          : [...issuesAfter.values()].slice(0, 3).join('; ')
        return this.err(`Change rejected — it would make the configuration invalid: ${detail}`)
      }

      let kept: string[] = []
      if (!isAuthorized) {
        const lock = isOverride ? null : lostLock(snapshot, config)
        const restrictions = keepRestrictions(snapshot, config, isOverride && action === 'remove')
        if (lock || restrictions.error) restoreConfig(config, snapshot)
        if (restrictions.error) return this.err(restrictions.error)
        if (lock) {
          return this.errProtected(
            { message: `'${lock}' is locked. Update individual fields instead.`, target: lock, level: 'locked' },
            this.lockDescription(path, value, action))
        }
        kept = restrictions.kept
      }

      if (segments[0] === 'compute') {
        const given = ownerGrants(snapshot.compute, config.compute, this.registeredEndpoints())
        const { grants, request, refused } = given
        if (refused) {
          restoreConfig(config, snapshot)
          return this.err(refused)
        }
        if (grants.length > 0) {
          const locked = lockViolation && this.lockDescription(path, value, action)
          lockViolation = { message: grants.map(g => g.message).join(' '), target: grants[0].target, level: 'locked_fields' }
          if (override !== request) {
            restoreConfig(config, snapshot)
            // On purpose also for authorized code: only a person gives an agent more places to run in.
            if (isAuthorized) lockViolation.message += ' Authorized code cannot do this, and nobody was asked. Make this sys_update_config call yourself, outside code: then the owner is asked.'
            return this.errProtected(lockViolation, (override ? 'What this gives changed after the last question. ' : '')
              + grantQuestion(given, locked), request)
          }
        }
      }

      workspace.setAgentConfig(config)
      const failed = this.onConfigChanged?.(config)

      // No Secrets: a locked setting changed by an authorized/human bypass must
      // never be silent — audit it and append a visible marker to the result.
      let marker = ''
      if (lockViolation && (isAuthorized || isOverride)) {
        const reason = isOverride
          ? 'human-approved override'
          : `authorized code bypass (${currentSourceOrUnknown()})`
        workspace.insertLog?.('warn', 'protection', 'bypass', lockViolation.target,
          `Changed locked setting "${lockViolation.target}" (${lockViolation.level}) — ${reason}`)
        marker = ` (⚠ protection override: ${lockViolation.level}, ${isOverride ? 'human-approved' : 'authorized'})`
      }

      if (kept.length > 0) marker += ` Kept ${kept.join(', ')}: only the owner can change it.`

      // The model's provider could not be built: setting what selects it is an
      // error, also when repeated (it changes nothing). Any other change took,
      // so it succeeds and says first where requests still go: a retried
      // append would add its item twice.
      if (failed && action === 'set' && selectsProvider(segments)) {
        return this.err(`Saved ${path}. ${failed.text}${marker}`)
      }
      const done = action === 'append' ? `Appended to ${path}.`
        : action === 'remove' ? `Removed index ${index} from ${path}.`
          : `Updated ${path}.`
      return { content: `${failed ? `${failed.text} ` : ''}${done}${marker}`, isError: false }
    } catch (error) {
      return this.err(`Failed to update config: ${String(error)}`)
    }
  }

  // ---------------------------------------------------------------------------
  // Path parsing
  // ---------------------------------------------------------------------------

  private parsePath(path: string): Segment[] {
    return path.split('.').map(seg => {
      const n = Number(seg)
      return Number.isInteger(n) && n >= 0 ? n : seg
    })
  }

  // ---------------------------------------------------------------------------
  // Name-based segment resolution
  // ---------------------------------------------------------------------------

  /**
   * Resolve name-based segments to numeric indices for arrays of named objects.
   * e.g. ["tools", "fs_read", "enabled"] → ["tools", 3, "enabled"]
   * when config.tools[3].name === "fs_read"
   */
  private resolveNamedSegments(config: AgentConfig, segments: Segment[]): Segment[] | string {
    const resolved: Segment[] = []
    let current: unknown = config

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]

      if (Array.isArray(current) && typeof seg === 'string') {
        // String segment on an array — look up by name property
        const idx = current.findIndex(
          (el: unknown) => el != null && typeof el === 'object' &&
            (el as Record<string, unknown>).name === seg
        )
        if (idx === -1) {
          return `No element named '${seg}' in ${resolved.join('.') || 'root'}.`
        }
        resolved.push(idx)
        current = current[idx]
      } else if (Array.isArray(current) && typeof seg === 'number') {
        resolved.push(seg)
        current = seg >= 0 && seg < current.length ? current[seg] : undefined
      } else if (current != null && typeof current === 'object') {
        resolved.push(seg)
        current = (current as Record<string, unknown>)[String(seg)]
      } else {
        // Can't navigate further — push remaining as-is (apply methods will handle errors)
        resolved.push(seg)
        current = undefined
      }
    }

    return resolved
  }

  // ---------------------------------------------------------------------------
  // Lock checking
  // ---------------------------------------------------------------------------

  private checkLocks(config: AgentConfig, segments: Segment[]): LockViolation | null {
    // Union in the code-level default locks (DEFAULT_LOCKED_PATHS) so these
    // dangerous capability toggles are locked for every agent — existing and
    // new — regardless of what is (or isn't) in the stored config's
    // locked_fields. See DEFAULT_LOCKED_PATHS for why this lives in code.
    const lockedFields = [...(config.locked_fields ?? []), ...DEFAULT_LOCKED_PATHS]

    // Check locked_fields for every prefix of the path
    let pathSoFar = ''
    for (const seg of segments) {
      if (typeof seg === 'number') continue // skip array indices in prefix matching
      pathSoFar = pathSoFar ? `${pathSoFar}.${seg}` : seg
      if (lockedFields.includes(pathSoFar)) {
        return { message: `'${pathSoFar}' is locked.`, target: pathSoFar, level: 'locked_fields' }
      }
    }

    // Check for locked child fields (prevents bypassing per-field locks via parent replacement)
    const childPrefix = pathSoFar + '.'
    if (lockedFields.some(f => f.startsWith(childPrefix))) {
      return {
        message: `'${pathSoFar}' contains locked sub-fields. Update individual fields instead.`,
        target: pathSoFar,
        level: 'locked_fields'
      }
    }

    // Walk the config checking locked: true on objects along the path
    let current: unknown = config
    for (let i = 0; i < segments.length; i++) {
      if (current == null || typeof current !== 'object') break
      const seg = segments[i]

      // Check locked on current object before descending
      if (!Array.isArray(current) && 'locked' in (current as Record<string, unknown>)) {
        if ((current as Record<string, unknown>).locked === true) {
          const lockPath = segments.slice(0, i).join('.')
          return { message: `'${lockPath || String(seg)}' is locked.`, target: lockPath || String(seg), level: 'locked' }
        }
      }

      // Descend
      if (Array.isArray(current)) {
        current = current[seg as number]
      } else {
        current = (current as Record<string, unknown>)[String(seg)]
      }
    }

    // Check if the resolved target itself is locked
    if (current != null && typeof current === 'object' && !Array.isArray(current)) {
      if ((current as Record<string, unknown>).locked === true) {
        return { message: `'${segments.join('.')}' is locked.`, target: segments.join('.'), level: 'locked' }
      }
    }

    return null
  }

  // ---------------------------------------------------------------------------
  // Field validation
  // ---------------------------------------------------------------------------

  private validateField(path: string, value: unknown, action: string, workspace: AdfWorkspace): string | null {
    if (action !== 'remove' && /^commands(?:\.\d+(?:\.lambda)?)?$/.test(path)) {
      const entries = path.endsWith('.lambda') ? [{ lambda: value }]
        : Array.isArray(value) ? value : [value]
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object' || typeof entry.lambda !== 'string') continue
        const ref = parseLambdaRef(entry.lambda)
        if ('error' in ref) return ref.error
        if (workspace.readFile(ref.file) === null) return `Lambda file "${ref.file}" not found. Write it first, then register the command.`
      }
    }

    if (path === 'name') {
      if (typeof value !== 'string' || value.trim().length === 0) {
        return 'name must be a non-empty string'
      }
      // The .adf file is renamed to match the agent name, so it must be a
      // valid file name on all platforms.
      if (/[<>:"/\\|?*\u0000-\u001f]/.test(value) || value.trim().endsWith('.')) {
        return 'name contains characters not allowed in file names'
      }
    }

    if (path === 'state') {
      if (!UPDATABLE_STATES.includes(value as (typeof UPDATABLE_STATES)[number])) {
        return `state must be one of: ${UPDATABLE_STATES.join(', ')}`
      }
    }

    if (path === 'logging.default_level') {
      const valid = ['debug', 'info', 'warn', 'error']
      if (typeof value !== 'string' || !valid.includes(value)) {
        return `logging.default_level must be one of: ${valid.join(', ')}`
      }
    }

    if (path === 'logging.max_rows') {
      if (value !== null && (typeof value !== 'number' || !Number.isInteger(value) || value < 1)) {
        return 'logging.max_rows must be a positive integer or null (unlimited)'
      }
    }

    // Shared patterns validation — a pattern may not start with a reserved
    // protocol-mailbox segment (inbox/card/health). Files under those segments
    // are unreachable anyway (the mesh server's reserved-segment guard 404s
    // them), so reject at config time with a clear error.
    if (path === 'serving.shared.patterns' || (path.startsWith('serving.shared.patterns.') && action === 'set')) {
      if (Array.isArray(value) && value.some((s: unknown) => typeof s === 'string' && startsWithReservedSegment(s))) {
        return `Shared patterns must not start with a reserved segment (${RESERVED_AGENT_PATH_SEGMENTS.join('/')})`
      }
    }
    if ((path === 'serving.shared.patterns' && action === 'append') || path.startsWith('serving.shared.patterns.')) {
      if (typeof value === 'string' && startsWithReservedSegment(value)) {
        return `Shared patterns must not start with a reserved segment (${RESERVED_AGENT_PATH_SEGMENTS.join('/')})`
      }
    }

    // Route validation (setting or appending a route object)
    if (this.isRouteObjectPath(path, action) && typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const err = this.validateRoute(value as Record<string, unknown>)
      if (err) return err
    }

    // Route array replacement
    if (path === 'serving.api' && action === 'set' && Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const err = this.validateRoute(value[i] as Record<string, unknown>)
        if (err) return `routes[${i}]: ${err}`
      }
    }

    // Trigger target validation (setting or appending a target object)
    if (this.isTargetObjectPath(path, action) && typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const err = this.validateTarget(value as Record<string, unknown>)
      if (err) return err
    }

    // Trigger targets array replacement
    if (/^triggers\.\w+\.targets$/.test(path) && action === 'set' && Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const err = this.validateTarget(value[i] as Record<string, unknown>)
        if (err) return `targets[${i}]: ${err}`
      }
    }

    return null
  }

  private isRouteObjectPath(path: string, action: string): boolean {
    // serving.api with append, or serving.api.N with set
    return (path === 'serving.api' && action === 'append') ||
           /^serving\.api\.\d+$/.test(path)
  }

  private isTargetObjectPath(path: string, action: string): boolean {
    // triggers.*.targets with append, or triggers.*.targets.N with set
    return (/^triggers\.\w+\.targets$/.test(path) && action === 'append') ||
           /^triggers\.\w+\.targets\.\d+$/.test(path)
  }

  private validateRoute(route: Record<string, unknown>): string | null {
    if (typeof route.path === 'string') {
      if (!route.path.startsWith('/')) return 'Route path must start with "/"'
      const firstSegment = route.path.replace(/^\/+/, '').split('/')[0]
      if ((RESERVED_AGENT_PATH_SEGMENTS as readonly string[]).includes(firstSegment)) {
        return `Route path must not use reserved segment "${firstSegment}" (${RESERVED_AGENT_PATH_SEGMENTS.join('/')} are protocol mailboxes)`
      }
    }
    if (typeof route.lambda === 'string') {
      const colonIdx = route.lambda.lastIndexOf(':')
      if (colonIdx <= 0) return 'Lambda must be in format "file.ts:functionName"'
    }
    return null
  }

  private validateTarget(target: Record<string, unknown>): string | null {
    const timings = [target.debounce_ms, target.interval_ms, target.batch_ms].filter(v => v !== undefined)
    if (timings.length > 1) return 'Only one timing modifier allowed per target'
    if (target.batch_count !== undefined && target.batch_ms === undefined) {
      return 'batch_count requires batch_ms'
    }
    if (target.scope !== 'system' && (target.lambda || target.warm !== undefined)) {
      return 'lambda and warm only allowed on system scope targets'
    }
    return null
  }

  // ---------------------------------------------------------------------------
  // Declaration integrity
  // ---------------------------------------------------------------------------

  /**
   * Stops the "fresh declaration" self-de-restriction route. The path-segment
   * guard blocks `tools.sys_update_config.restricted`, but an
   * `append` of `{ name: 'sys_update_config', restricted: false }` contains no
   * banned segment and would shadow the restricted entry. Two rules:
   *
   *  1. An appended (or newly set) declaration may not reuse the `name`/`id` of
   *     an existing element in that array — duplicates are always shadowing.
   *  2. A declaration may not carry `restricted: false` / `locked: false` when
   *     the tool's effective declaration (current config, else DEFAULT_TOOLS)
   *     has that flag true.
   */
  private checkDeclarationIntegrity(
    config: AgentConfig,
    segments: Segment[],
    value: unknown,
    action: 'set' | 'append' | 'remove',
    isAuthorized: boolean
  ): string | null {
    if (action === 'remove') return null

    // Normalize the array this write targets. Segments are already resolved, so
    // both "tools", "tools.3" and "tools.sys_code" collapse to "tools".
    const normalized = segments.filter((seg) => typeof seg !== 'number').join('.')
    if (!DECLARATION_ARRAYS.has(normalized)) return null

    const isElementSet = action === 'set' && typeof segments[segments.length - 1] === 'number'
    const incoming: unknown[] =
      action === 'append' ? [value]
        : isElementSet ? [value]
          : Array.isArray(value) ? value
            : []
    if (incoming.length === 0) return null

    // Existing siblings, minus the element being replaced in an element-set.
    const existingArray = this.readArrayAt(config, isElementSet ? segments.slice(0, -1) : segments)
    const replacedIndex = isElementSet ? (segments[segments.length - 1] as number) : -1
    const siblings = normalized === 'commands' && action === 'set' && !isElementSet
      ? [] : (existingArray ?? []).filter((_, i) => i !== replacedIndex)

    const seen = new Set<string>()
    for (const entry of incoming) {
      if (normalized === 'commands' && !isAuthorized && entry && typeof entry === 'object' && (entry as Record<string, unknown>).locked === true) {
        return 'Only the owner can lock a command.'
      }
      const key = declarationKey(entry)
      if (!key) continue

      if (seen.has(key) || siblings.some((el) => declarationKey(el) === key)) {
        return `A declaration named '${key}' already exists in '${normalized}'. ` +
          `Update the existing entry instead of adding a duplicate.`
      }
      seen.add(key)

      const decl = entry as Record<string, unknown>
      if (normalized === 'tools') {
        const effective = effectiveToolRestrictions(config, key)
        if (effective.restricted && decl.restricted === false) {
          return `Cannot declare '${key}' with restricted: false — it is a restricted tool.`
        }
        if (effective.locked && decl.locked === false) {
          return `Cannot declare '${key}' with locked: false — it is locked.`
        }
      } else {
        // Routes/connections/taps: never let a write clear an existing lock.
        const current = siblings.find((el) => declarationKey(el) === key) as Record<string, unknown> | undefined
        if (current?.locked === true && decl.locked === false) {
          return `Cannot declare '${key}' with locked: false — it is locked.`
        }
      }
    }
    return null
  }

  /** Read the array at `segments`, or null when the path is not an array. */
  private readArrayAt(config: AgentConfig, segments: Segment[]): unknown[] | null {
    let current: unknown = config
    for (const seg of segments) {
      if (current == null || typeof current !== 'object') return null
      current = Array.isArray(current)
        ? current[seg as number]
        : (current as Record<string, unknown>)[String(seg)]
    }
    return Array.isArray(current) ? current : null
  }

  // ---------------------------------------------------------------------------
  // Apply change
  // ---------------------------------------------------------------------------

  private applyChange(
    config: AgentConfig,
    segments: Segment[],
    value: unknown,
    action: 'set' | 'append' | 'remove',
    index?: number,
    isOverride?: boolean
  ): string | LockViolation | null {
    if (action === 'set') {
      return this.applySet(config, segments, value, isOverride)
    } else if (action === 'append') {
      return this.applyAppend(config, segments, value)
    } else {
      return this.applyRemove(config, segments, index!, isOverride)
    }
  }

  private applySet(config: AgentConfig, segments: Segment[], value: unknown, isOverride?: boolean): string | LockViolation | null {
    if (segments.length === 0) return 'Empty path.'

    // Navigate to the parent of the final segment, auto-creating intermediates
    let current: unknown = config
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]
      const nextSeg = segments[i + 1]

      if (Array.isArray(current)) {
        if (typeof seg !== 'number' || seg < 0 || seg >= current.length) {
          return `Index ${seg} out of bounds at ${segments.slice(0, i + 1).join('.')}.`
        }
        current = current[seg]
      } else if (current != null && typeof current === 'object') {
        const obj = current as Record<string, unknown>
        const key = String(seg)
        if (obj[key] === undefined || obj[key] === null) {
          // Auto-create intermediate: array if next segment is numeric, else object
          obj[key] = typeof nextSeg === 'number' ? [] : {}
        }
        current = obj[key]
      } else {
        return `Cannot traverse path at '${segments.slice(0, i + 1).join('.')}' — not an object.`
      }
    }

    const finalSeg = segments[segments.length - 1]

    // When replacing an entire array, check for locked elements
    if (Array.isArray(value) && current != null && typeof current === 'object') {
      const existing = Array.isArray(current)
        ? current[finalSeg as number]
        : (current as Record<string, unknown>)[String(finalSeg)]
      if (Array.isArray(existing)) {
        const lockedCount = existing.filter(
          (el: unknown) => el != null && typeof el === 'object' && (el as Record<string, unknown>).locked === true
        ).length
        if (lockedCount > 0 && !isOverride) {
          return {
            message: `Cannot replace array: ${lockedCount} locked element(s). Use append/remove instead.`,
            target: segments.join('.'),
            level: 'locked'
          }
        }
      }
    }

    // When replacing an individual array element, check if it's locked
    if (typeof finalSeg === 'number' && Array.isArray(current)) {
      if (finalSeg < 0 || finalSeg >= current.length) {
        return `Index ${finalSeg} out of bounds (${current.length} elements).`
      }
      const existing = current[finalSeg]
      if (existing != null && typeof existing === 'object' && (existing as Record<string, unknown>).locked === true && !isOverride) {
        return { message: `Element at index ${finalSeg} is locked.`, target: segments.join('.'), level: 'locked' }
      }
      current[finalSeg] = value
    } else if (current != null && typeof current === 'object' && !Array.isArray(current)) {
      (current as Record<string, unknown>)[String(finalSeg)] = value
    } else {
      return `Cannot set '${segments.join('.')}' — parent is not an object.`
    }

    return null
  }

  private applyAppend(config: AgentConfig, segments: Segment[], value: unknown): string | null {
    // Navigate to the target array, auto-creating intermediates
    let current: unknown = config
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]
      const nextSeg = i < segments.length - 1 ? segments[i + 1] : undefined

      if (Array.isArray(current)) {
        if (typeof seg !== 'number' || seg < 0 || seg >= current.length) {
          return `Index ${seg} out of bounds at ${segments.slice(0, i + 1).join('.')}.`
        }
        current = current[seg]
      } else if (current != null && typeof current === 'object') {
        const obj = current as Record<string, unknown>
        const key = String(seg)
        if (i === segments.length - 1) {
          // Final segment — this should be the array or undefined
          if (obj[key] === undefined || obj[key] === null) {
            obj[key] = []
          }
          current = obj[key]
        } else {
          if (obj[key] === undefined || obj[key] === null) {
            obj[key] = typeof nextSeg === 'number' ? [] : {}
          }
          current = obj[key]
        }
      } else {
        return `Cannot traverse path at '${segments.slice(0, i + 1).join('.')}' — not an object.`
      }
    }

    if (!Array.isArray(current)) {
      return `'${segments.join('.')}' is not an array. Use action "set" instead.`
    }

    current.push(value)
    return null
  }

  private applyRemove(config: AgentConfig, segments: Segment[], index: number, isOverride?: boolean): string | LockViolation | null {
    // Navigate to the target array
    let current: unknown = config
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]
      if (Array.isArray(current)) {
        if (typeof seg !== 'number' || seg < 0 || seg >= current.length) {
          return `Index ${seg} out of bounds at ${segments.slice(0, i + 1).join('.')}.`
        }
        current = current[seg]
      } else if (current != null && typeof current === 'object') {
        current = (current as Record<string, unknown>)[String(seg)]
      } else {
        return `Cannot traverse path at '${segments.slice(0, i + 1).join('.')}' — not an object.`
      }
    }

    if (!Array.isArray(current)) {
      return `'${segments.join('.')}' is not an array.`
    }

    if (index < 0 || index >= current.length) {
      return `Index ${index} out of bounds (${current.length} elements).`
    }

    // Check if element is locked
    const element = current[index]
    if (element != null && typeof element === 'object' && (element as Record<string, unknown>).locked === true && !isOverride) {
      return { message: `Element at index ${index} is locked.`, target: segments.join('.'), level: 'locked' }
    }

    current.splice(index, 1)
    return null
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private err(message: string): ToolResult {
    return { content: message + HINT, isError: true }
  }

  /** A human-overridable lock denial: carries structured protection detail so callers can start HIL. */
  private errProtected(v: LockViolation, description?: string, request?: string): ToolResult {
    return {
      content: v.message + HINT,
      isError: true,
      protection: { kind: 'config_lock', target: v.target, level: v.level, description, ...(request ? { request } : {}) }
    }
  }

  /**
   * Compact human-facing title for a locked-setting change, built from the
   * ORIGINAL dot-path (nicer than the resolved numeric-index target). Rendered
   * as the HIL approval title. Names the concrete toggle when it can. The agent
   * writes the path and the value, so both are cleaned and shortened.
   */
  private lockDescription(path: string, value: unknown, action: 'set' | 'append' | 'remove'): string {
    const named = quotedShort(path)
    if (action === 'set' && typeof value === 'boolean' && /^[\w.-]+\.enabled$/.test(path)) {
      return `${value ? 'Enable' : 'Disable'} ${path.replace(/\.enabled$/, '')} — changing a locked setting`
    }
    if (action === 'remove') return `Remove an item from ${named} — changing a locked setting`
    if (action === 'append') return `Add ${shownValue(value)} to ${named} — changing a locked setting`
    if (action === 'set') {
      // Non-.enabled sets (e.g. stream_bind.host_process_bind: true) need the
      // VALUE surfaced in the title, not just the path — otherwise an owner
      // approving a dangerous capability toggle (≈ code execution) sees only
      // a bland "Change locked setting" with no indication of what it's being
      // set to.
      return `Set ${named} to ${shownValue(value)} — changing a locked setting`
    }
    return `Change locked setting ${named}`
  }

  toProviderFormat(): ToolProviderFormat {
    return {
      name: this.name,
      description: this.description,
      input_schema: zodToJsonSchema(this.inputSchema) as Record<string, unknown>
    }
  }
}
