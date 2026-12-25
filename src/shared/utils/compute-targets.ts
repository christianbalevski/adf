import {
  BUILT_IN_COMPUTE_TARGETS,
  type ExecutionTarget,
} from '../types/compute.types'
import type { ComputeConfig } from '../types/adf-v02.types'

const BUILT_INS = new Set<string>(BUILT_IN_COMPUTE_TARGETS)
/** fs_transfer's name for the agent's own files: never the name of a target. */
const AGENT_FILES = 'vfs'
const RESERVED = new Set<string>([...BUILT_INS, AGENT_FILES])
/** Between an endpoint's name and the name an agent registered on it. No
 *  endpoint has it in its own name, so a registered name always shows where it leads. */
const REGISTERED = '--'
const VALID_ALIAS = /^[a-z][a-z0-9-]{0,47}$/

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'container'
}

export function baseExecutionTargetAlias(name: string, engine: ExecutionTarget['engine']): string {
  const nameSlug = slug(name)
  return nameSlug.startsWith(`${engine}-`) ? nameSlug : `${engine}-${nameSlug}`
}

/** The names agents use. What an agent registered is called `<endpoint>--<name>`. */
export function resolveExecutionTargetAliases(
  targets: ExecutionTarget[],
): Array<{ alias: string; target: ExecutionTarget }> {
  const byId = new Map(targets.map(target => [target.id, target]))
  const registration = (target: ExecutionTarget) => {
    const saved = savedRegistration(target.id)
    const endpoint = saved && byId.get(saved.base)
    return saved && endpoint && { endpoint, name: saved.alias }
  }
  const used = new Set<string>(BUILT_INS)
  const aliases = new Map<ExecutionTarget, string>()
  const owned = targets.filter(target => !registration(target))
  for (const target of owned) {
    const requested = target.alias?.trim()
    const base = requested && VALID_ALIAS.test(requested) && !BUILT_INS.has(requested)
      ? requested
      : baseExecutionTargetAlias(target.name, target.engine)
    let alias = base
    let suffix = 2
    while (used.has(alias)) alias = `${base.slice(0, 44)}-${suffix++}`
    used.add(alias)
    aliases.set(target, alias)
  }
  const claim = (target: ExecutionTarget, base: string): void => {
    let alias = base
    let suffix = 2
    while (used.has(alias)) alias = `${base}-${suffix++}`
    used.add(alias)
    aliases.set(target, alias)
  }
  // A target saved as `vfs`, or with `--` in its name, before those were
  // reserved gets another name. Every other target keeps the one it had, and the
  // new one comes from the ID, so it never passes to another target when the list changes.
  for (const target of owned) {
    const alias = aliases.get(target)!
    if (alias !== AGENT_FILES && !alias.includes(REGISTERED)) continue
    used.delete(alias)
    const base = alias === AGENT_FILES ? `${target.engine}-${AGENT_FILES}` : alias.replace(/-+/g, '-')
    claim(target, `${base}-${shortHash(target.id)}`)
  }
  for (const target of targets) {
    const registered = registration(target)
    if (registered) claim(target, `${aliases.get(registered.endpoint)}${REGISTERED}${registered.name}`)
  }
  return targets.map(target => ({ alias: aliases.get(target)!, target }))
}

/** What the agent called a registered target, from the full name it has. */
export function registeredName(alias: string): string | undefined {
  const at = alias.indexOf(REGISTERED)
  return at < 0 ? undefined : alias.slice(at + REGISTERED.length)
}

/** FNV-1a. This file also runs in the renderer, without node:crypto. */
function shortHash(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193)
  return (hash >>> 0).toString(36)
}

export function nextExecutionTargetAlias(
  name: string,
  engine: ExecutionTarget['engine'],
  targets: ExecutionTarget[],
): string {
  const existing = new Set(resolveExecutionTargetAliases(targets).map(({ alias }) => alias))
  // Without a dash at the end: with a number behind it that would be `--`.
  const short = (length?: number) => baseExecutionTargetAlias(name, engine).slice(0, length).replace(/-+$/, '')
  let alias = short()
  let suffix = 2
  while (existing.has(alias) || RESERVED.has(alias)) alias = `${short(44)}-${suffix++}`
  return alias
}

export function targetEndpoint(target: ExecutionTarget): string {
  if (target.engine === 'ssh') return target.connection
  return target.kind === 'remote-container' ? target.connection + '/' + target.containerRef : target.containerRef
}

/** Profile names only. No user-supplied connection flags, URLs or credentials. */
export function isExecutionTarget(value: unknown): value is ExecutionTarget {
  const t = value as Partial<ExecutionTarget> | null
  if (!t || typeof t.id !== 'string' || !t.id.trim() || BUILT_INS.has(t.id)
    || typeof t.name !== 'string' || !t.name.trim()
    || (t.alias !== undefined && typeof t.alias !== 'string')
    || typeof t.workdir !== 'string' || !t.workdir.startsWith('/') || /[\0\r\n]/.test(t.workdir)) return false
  if (t.kind !== 'local-container' && (!('connection' in t) || typeof t.connection !== 'string'
    || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(t.connection))) return false
  if (t.engine === 'ssh') return ['local-server', 'remote-server', 'local-vm', 'remote-vm'].includes(t.kind ?? '')
  return (t.kind === 'local-container' || t.kind === 'remote-container')
    && (t.engine === 'docker' || t.engine === 'podman')
    && typeof t.containerRef === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(t.containerRef)
    && (t.expectedContainerId === undefined || typeof t.expectedContainerId === 'string' && /^[a-f0-9]{12,64}$/.test(t.expectedContainerId))
}

/** Agent registrations are scoped to an existing assignment. The suffix
 * selects a name and cwd, never a new engine, container, SSH user or profile. */
export function targetRegistration(id: string) {
  const registration = savedRegistration(id)
  return registration?.alias === AGENT_FILES ? undefined : registration
}

/** Also reads a registration saved as `vfs` before that name was reserved: it
 * keeps working, under the name resolveExecutionTargetAliases gives it. */
function savedRegistration(id: string) {
  const match = /^([^#]+)#([a-z][a-z0-9-]{0,47}):(\/[^\0\r\n]{0,1023})$/.exec(id)
  if (match && !BUILT_INS.has(match[2]) && !BUILT_INS.has(match[1])) {
    return { base: match[1], alias: match[2], workdir: match[3] }
  }
}

/**
 * The target IDs a config assigns, or undefined when it assigns none and the
 * defaults apply. An agent file can hold any value here: one that is not text
 * names no target, but it still counts as an assignment, so it never opens the
 * defaults.
 */
export function configuredTargetIds(compute: ComputeConfig | undefined): string[] | undefined {
  const listed: unknown = compute?.allowed_targets ?? (compute?.target ? [compute.target] : undefined)
  if (listed === undefined) return undefined
  return Array.isArray(listed) ? listed.filter(id => typeof id === 'string') : []
}

/** The assigned endpoint behind `id`: itself, or what an agent registered it on. */
export function registeredEndpoint(id: string): string {
  return savedRegistration(id)?.base ?? id
}

/** The IDs in effect: a registration counts only while its endpoint is itself assigned. */
export function activeTargetIds(ids: string[]): string[] {
  return ids.filter(id => ids.includes(registeredEndpoint(id)))
}

/** For an owner's explicit choice: add the endpoint each registration needs. */
export function withRegistrationBases(ids: string[]): string[] {
  return [...new Set(ids.flatMap(id => [registeredEndpoint(id), id]))]
}

/** `ids` is one agent's assignment. */
export function assignedTargets(targets: ExecutionTarget[], ids: string[]): ExecutionTarget[] {
  const byId = new Map(targets.map(t => [t.id, t]))
  const scoped: ExecutionTarget[] = []
  for (const id of new Set(activeTargetIds(ids))) {
    const reg = savedRegistration(id)
    const base = reg && byId.get(reg.base)
    if (reg && base) scoped.push({ ...base, id, alias: reg.alias, name: `${base.name} / ${reg.alias}`, workdir: reg.workdir })
  }
  return [...targets, ...scoped]
}
