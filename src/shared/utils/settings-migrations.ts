import { parseNetwork, type NetworkRules } from './agent-network'
import { repairPolicy, validatePolicy } from './compute-policy'
/**
 * Settings store migrations (FileSettingsStore; Studio's client settings run
 * the ones for their keys). Electron-free — pure functions over the plain
 * settings object, so a loaded store can never keep stale values (e.g. a
 * pre-existing partial compute.containerPackages missing VNC packages).
 *
 * Each migration mutates `data` in place and reports which top-level keys
 * changed so callers can persist exactly those keys.
 */

import { z } from 'zod'
import { DEFAULT_BASE_PROMPT, DEFAULT_COMPACTION_PROMPT, DEFAULT_TOOL_PROMPTS, DEFAULT_DYNAMIC_PROMPTS, MIND_PROMPT_SECTION, SOUL_PROMPT_SECTION } from '../constants/adf-defaults'
import { withBuiltInAdapterRegistrations } from '../constants/adapter-registry'
import { DEFAULT_COMPUTE_SETTINGS } from '../constants/compute-defaults'
import type { AdapterRegistration } from '../types/channel-adapter.types'
import { mergeHostApprovals } from './mcp-host-approval'

/** A compute write's `hostApprovals` (HostApprovalChange, by server name). */
const HOST_APPROVAL_CHANGES = z.record(z.string(), z.object({
  source: z.string().optional(), commands: z.record(z.string(), z.string()).optional(), ifApproved: z.literal(true).optional(),
}).nullable())

export interface SettingsMigrationResult {
  changed: boolean
  /** Top-level settings keys mutated by the migrations. */
  changedKeys: string[]
}

/** Required container packages that must always be present. */
const REQUIRED_CONTAINER_PACKAGES = DEFAULT_COMPUTE_SETTINGS.containerPackages

/** File placeholder that carries the runtime-generated skill catalog into the prompt. */
const SKILLS_REGISTRY_PLACEHOLDER = '{{skills-registry.json}}'

/**
 * The mind section text as shipped before the mind-wiki rework. Saved custom
 * base prompts containing this exact text are upgraded in place to the new
 * MIND_PROMPT_SECTION; kept verbatim so the replace can match.
 */
export const LEGACY_MIND_PROMPT_SECTION = `

## Your Mind

Your private working memory (\`mind.md\`), snapshotted at the start of each session. Keep it current with \`fs_write\` as you learn — it is how you carry context across sessions.

{{mind.md}}`

/**
 * Run every settings migration in the canonical order (adapters, compute,
 * tool prompts, skills placeholder, soul, mind, prompt auto-update, ui font).
 * Idempotent.
 */
export function applySettingsMigrations(data: Record<string, unknown>): SettingsMigrationResult {
  const changedKeys = new Set<string>()
  if (migrateBuiltInAdapters(data)) changedKeys.add('adapters')
  if (migrateComputeDefaults(data)) changedKeys.add('compute')
  if (migrateToolPrompts(data)) changedKeys.add('toolPrompts')
  if (migrateSkillsPromptPlaceholder(data)) changedKeys.add('toolPrompts')
  if (migrateGlobalSystemPromptSoul(data)) changedKeys.add('globalSystemPrompt')
  if (migrateGlobalSystemPromptMind(data)) changedKeys.add('globalSystemPrompt')
  for (const key of applyPromptUpdates(data)) changedKeys.add(key)
  for (const key of migrateUiFontSystemDefault(data)) changedKeys.add(key)
  return { changed: changedKeys.size > 0, changedKeys: [...changedKeys] }
}

/**
 * The migrations of client keys (§4.1 of docs/design/daemon-backend.md) only.
 * Studio runs these on studio-client-settings.json, the one
 * file that holds client keys; the daemon's file never sees them. Same
 * contract as applySettingsMigrations.
 */
export function applyClientSettingsMigrations(data: Record<string, unknown>): SettingsMigrationResult {
  const changedKeys = migrateUiFontSystemDefault(data)
  return { changed: changedKeys.length > 0, changedKeys }
}

/** Owner opt-in (Settings → Prompts): overwrite every prompt when the shipped defaults change. */
export const PROMPT_AUTO_UPDATE_KEY = 'autoApplyPromptUpdates'
/** Fingerprint of the shipped prompt defaults last written by the auto-update. */
export const PROMPT_DEFAULTS_APPLIED_KEY = 'promptDefaultsApplied'

/** Every shipped prompt, keyed by the settings key that stores it. */
export function currentPromptDefaults(): { globalSystemPrompt: string; compactionPrompt: string; toolPrompts: Record<string, string> } {
  return {
    globalSystemPrompt: DEFAULT_BASE_PROMPT,
    compactionPrompt: DEFAULT_COMPACTION_PROMPT,
    toolPrompts: { ...DEFAULT_TOOL_PROMPTS, ...DEFAULT_DYNAMIC_PROMPTS },
  }
}

/** FNV-1a over the shipped prompts — changes whenever a release changes any of them. */
export function promptDefaultsFingerprint(): string {
  const text = JSON.stringify(currentPromptDefaults())
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0') + ':' + text.length
}

/**
 * With auto-update on, a release whose shipped prompts differ from the last
 * applied set overwrites all three prompt keys, customizations included.
 * Edits made after an apply survive until the next release changes a default.
 */
function applyPromptUpdates(data: Record<string, unknown>): string[] {
  if (data[PROMPT_AUTO_UPDATE_KEY] !== true) return []
  const fingerprint = promptDefaultsFingerprint()
  if (data[PROMPT_DEFAULTS_APPLIED_KEY] === fingerprint) return []
  Object.assign(data, currentPromptDefaults())
  data[PROMPT_DEFAULTS_APPLIED_KEY] = fingerprint
  console.log('[Settings] Applied updated default prompts')
  return ['globalSystemPrompt', 'compactionPrompt', 'toolPrompts', PROMPT_DEFAULTS_APPLIED_KEY]
}

/** One-time marker: set once the system-font default has been applied. */
export const UI_FONT_SYSTEM_MIGRATION_KEY = 'uiFontSystemDefaultApplied'

/**
 * The interface font default moved back from the bundled Inter Tight to the
 * system face (Inter Tight read as hard on the eyes at UI sizes). Stores on
 * Inter Tight — which an earlier one-shot wrote for everyone on the default —
 * move to System once; any other explicit choice is kept. The marker makes it
 * one-shot, so picking Inter Tight afterwards sticks. Deliberately NOT in
 * createSettingsDefaults: the defaults merge would set it before this runs and
 * existing stores would never migrate.
 */
function migrateUiFontSystemDefault(data: Record<string, unknown>): string[] {
  if (data[UI_FONT_SYSTEM_MIGRATION_KEY] === true) return []
  data[UI_FONT_SYSTEM_MIGRATION_KEY] = true
  if (data.uiFont === undefined || data.uiFont === 'inter-tight') {
    data.uiFont = 'system'
    return [UI_FONT_SYSTEM_MIGRATION_KEY, 'uiFont']
  }
  return [UI_FONT_SYSTEM_MIGRATION_KEY]
}

/** A settings value refused by validation. The daemon answers 400. */
export class InvalidSettingError extends Error {
  readonly code = 'invalid_setting'
}

/**
 * Merge semantics for a settings set(): compute settings are updated from
 * several independent controls, so partial updates must merge into the
 * current value — an execution-target write cannot erase machine or
 * host-access settings (and vice versa). Host approvals change only by name
 * (mergeHostApprovals). All other keys replace wholesale.
 */
export function mergeSettingsValue(current: unknown, key: string, value: unknown): unknown {
  if (key === 'compute' && value && typeof value === 'object' && !Array.isArray(value)) {
    // Never let a stale full settings write erase another agent's rules.
    const { networkEdit, networks: _snapshot, ...other } = value as Record<string, unknown>
    value = other
    if (networkEdit !== undefined) {
      const { agentId, rule } = (networkEdit ?? {}) as { agentId?: unknown; rule?: { mode?: unknown } }
      if (typeof agentId !== 'string' || !agentId.trim() || Object.hasOwn(Object.prototype, agentId)) {
        throw new InvalidSettingError('Choose an agent ID.')
      }
      const networks = { ...(current as { networks?: NetworkRules })?.networks }
      if (rule?.mode === 'inherit') delete networks[agentId]
      else {
        try { networks[agentId] = parseNetwork(rule) }
        catch (error) { throw new InvalidSettingError((error as Error).message) }
      }
      other.networks = networks
    }
    if ('policy' in other && other.policy !== undefined && other.policy !== null) {
      if (typeof other.policy !== 'object' || Array.isArray(other.policy)) throw new InvalidSettingError('Compute policy must be an object.')
      // A partial policy changes only its own fields.
      const policy = { ...repairPolicy((current as { policy?: unknown } | null | undefined)?.policy).policy, ...other.policy }
      const error = validatePolicy(policy)
      if (error) throw new InvalidSettingError(error)
      value = { ...other, policy }
    }
    const stored = current && typeof current === 'object' && !Array.isArray(current)
      ? (current as Record<string, unknown>)
      : {}
    const { hostApprovals, hostApproved, hostApprovedSources: _sources, hostApprovedCommands: _commands, ...rest } = value as Record<string, unknown>
    if (hostApprovals !== undefined && !HOST_APPROVAL_CHANGES.safeParse(hostApprovals).success) throw new InvalidSettingError('hostApprovals must map server names to an approval, or to null to revoke it.')
    const { ignored, ...approvals } = mergeHostApprovals(stored, { hostApprovals, hostApproved })
    if (ignored.length) console.warn(`[Settings] Not approved for the host: ${ignored.join(', ')}. The write came from a client with an older list; approve it again if it should run on the host.`)
    return { ...stored, ...rest, ...approvals }
  }
  return value
}

/** Ensure built-in channel adapters are always available to the runtime. */
function migrateBuiltInAdapters(data: Record<string, unknown>): boolean {
  const saved = Array.isArray(data.adapters)
    ? data.adapters as AdapterRegistration[]
    : []
  const merged = withBuiltInAdapterRegistrations(saved)
  if (JSON.stringify(saved) !== JSON.stringify(merged)) {
    data.adapters = merged
    console.log('[Settings] Migrated adapters — added built-in channel adapters')
    return true
  }
  return false
}

/** Ensure saved compute settings include all required packages and fields. */
function migrateComputeDefaults(data: Record<string, unknown>): boolean {
  const saved = data.compute as Record<string, unknown> | undefined
  if (!saved) return false // No saved compute settings — DEFAULTS will apply

  // Remove stale Alpine package names that don't exist on Debian
  // Alpine names → python3-pip on Debian; matchbox/icewm → openbox (desktop switch)
  const STALE_PACKAGES = ['py3-pip', 'python3-full', 'matchbox-window-manager', 'icewm']
  const savedPkgs = (saved.containerPackages as string[]) ?? []
  let merged = savedPkgs.filter((p) => !STALE_PACKAGES.includes(p))
  let changed = merged.length !== savedPkgs.length

  // Merge required packages into saved list
  for (const pkg of REQUIRED_CONTAINER_PACKAGES) {
    if (!merged.includes(pkg)) {
      merged.push(pkg)
      changed = true
    }
  }

  // Deduplicate
  const deduped = [...new Set(merged)]
  if (deduped.length !== merged.length) { merged = deduped; changed = true }

  if (changed) {
    saved.containerPackages = merged
  }

  // Ensure new fields exist with defaults
  if (!saved.containerImage) { saved.containerImage = DEFAULT_COMPUTE_SETTINGS.containerImage; changed = true }
  if (!saved.machineCpus) { saved.machineCpus = DEFAULT_COMPUTE_SETTINGS.machineCpus; changed = true }
  if (!saved.machineMemoryMb) { saved.machineMemoryMb = DEFAULT_COMPUTE_SETTINGS.machineMemoryMb; changed = true }
  if (!Array.isArray(saved.executionTargets)) { saved.executionTargets = []; changed = true }

  if (changed) {
    data.compute = saved
    console.log('[Settings] Migrated compute defaults — added missing packages/fields')
  }
  return changed
}

/**
 * Prompt keys dropped from saved settings, each mapped to the key its saved
 * value (customized or not) moves to, or null when it no longer injects
 * anywhere. adf_shell: the shell guide moved into the ShellTool description so
 * it rides with the schema (hidden shell = zero context). dyn_idle_reminder:
 * the idle reminder left the per-turn dynamic instructions for the cached
 * system prompt.
 */
const MOVED_TOOL_PROMPT_KEYS: Record<string, string | null> = {
  adf_shell: null,
  dyn_idle_reminder: '_idle_reminder',
}

/**
 * Superseded default texts for prompt keys whose shipped default changed.
 * A saved value that exactly matches an old default was never customized, so
 * it is upgraded in place to the current default; any other saved value is
 * user-edited and left untouched.
 */
const OUTDATED_TOOL_PROMPT_DEFAULTS: Record<string, string[]> = {
  _autonomous: [
    '## Autonomous Mode\n\nYou are in autonomous mode: no human input this session. Report progress with `say`, put results in your final response, and call `sys_set_state` when your work is complete.',
  ],
  _idle_reminder: [
    'If you have completed your current work, call `sys_set_state` with state "idle" to yield.',
  ],
  dyn_inbox_hint: [
    '[Inbox: {{unread}} unread] Use msg_read to fetch and process your messages.',
  ],
  // Reply routing moved into the msg_send tool schema (parent_id description);
  // the current default template is blank, which suppresses the injection.
  dyn_inbox_reply_routing: [
    'IMPORTANT: To reply to an external message (e.g. Telegram), you MUST call msg_send with parent_id set to the inbox message\'s id and leave the "to" field empty. Do NOT put the sender in "to" — the parent_id is required for correct routing (it determines which chat/group to reply in). The reply will be routed back through the correct channel automatically.',
  ],
}

/** Backfill new tool prompt keys from defaults into saved settings. */
function migrateToolPrompts(data: Record<string, unknown>): boolean {
  const saved = data.toolPrompts as Record<string, string> | undefined
  if (!saved) return false // No saved toolPrompts — DEFAULTS will apply

  const defaults: Record<string, string> = { ...DEFAULT_TOOL_PROMPTS, ...DEFAULT_DYNAMIC_PROMPTS }
  let changed = false
  for (const [from, to] of Object.entries(MOVED_TOOL_PROMPT_KEYS)) {
    if (!(from in saved)) continue
    if (to && !(to in saved)) saved[to] = saved[from]
    delete saved[from]
    changed = true
  }
  for (const [key, value] of Object.entries(defaults)) {
    if (!(key in saved)) {
      saved[key] = value
      changed = true
    }
  }
  for (const [key, oldTexts] of Object.entries(OUTDATED_TOOL_PROMPT_DEFAULTS)) {
    if (key in saved && oldTexts.includes(saved[key]) && saved[key] !== (defaults[key] ?? '')) {
      saved[key] = defaults[key] ?? ''
      changed = true
    }
  }
  if (changed) {
    data.toolPrompts = saved
    console.log('[Settings] Migrated toolPrompts — added missing keys / moved or removed stale keys')
  }
  return changed
}

/**
 * Ensure the skills prompt section still injects the runtime-generated catalog.
 * Sibling of the `{{mind.md}}` backfill below, one level down: the skills
 * section is a tool prompt, not the base prompt, so the token is repaired in
 * `toolPrompts._skills`.
 *
 * `migrateToolPrompts` already writes the shipped default for anyone who has no
 * `_skills` key, so this only fires for a value that was saved and then edited
 * to drop `{{skills-registry.json}}` — where the section would otherwise
 * describe a catalog that never arrives. A blank section is left blank: that is
 * the documented way to suppress an injection. Idempotent.
 */
function migrateSkillsPromptPlaceholder(data: Record<string, unknown>): boolean {
  const saved = data.toolPrompts as Record<string, string> | undefined
  const section = saved?._skills
  if (typeof section !== 'string' || section.trim() === '') return false
  if (section.includes(SKILLS_REGISTRY_PLACEHOLDER)) return false
  saved!._skills = section.trimEnd() + `\n\n${SKILLS_REGISTRY_PLACEHOLDER}`
  data.toolPrompts = saved
  console.log('[Settings] Migrated toolPrompts._skills — backfilled {{skills-registry.json}} injection')
  return true
}

/**
 * Ensure a persisted custom base prompt injects soul.md. Runs before the mind
 * migration so a prompt missing both sections gains them in the default
 * soul-then-mind order. Idempotent.
 */
function migrateGlobalSystemPromptSoul(data: Record<string, unknown>): boolean {
  const prompt = data.globalSystemPrompt
  if (typeof prompt !== 'string') return false
  if (prompt.includes('{{soul.md}}')) return false
  data.globalSystemPrompt = prompt.trimEnd() + SOUL_PROMPT_SECTION
  console.log('[Settings] Migrated globalSystemPrompt — backfilled {{soul.md}} injection')
  return true
}

/** Normalize CRLF to LF so string matching is line-ending agnostic. */
function normalizeEol(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

/**
 * Ensure a persisted custom base prompt still injects mind, with current
 * guidance. Two cases, both idempotent:
 * - The prompt contains the pre-rework mind section verbatim → replace it in
 *   place with the new MIND_PROMPT_SECTION (mind-wiki rules).
 * - The prompt lacks the `{{mind.md}}` token entirely (saved before the
 *   placeholder existed) → append the new section.
 * Prompts with the token but custom surrounding text are left untouched —
 * the user edited them deliberately.
 *
 * Matching and replacement run on `\r\n`→`\n` normalized copies of both the
 * prompt and the constants, so a CRLF-saved prompt (or a CRLF build of the
 * constants) still migrates. When the legacy section is replaced, the stored
 * result is the normalized prompt (LF line endings throughout).
 */
function migrateGlobalSystemPromptMind(data: Record<string, unknown>): boolean {
  const prompt = data.globalSystemPrompt
  if (typeof prompt !== 'string') return false
  const normalizedPrompt = normalizeEol(prompt)
  const normalizedLegacy = normalizeEol(LEGACY_MIND_PROMPT_SECTION)
  if (normalizedPrompt.includes(normalizedLegacy)) {
    data.globalSystemPrompt = normalizedPrompt.replace(normalizedLegacy, normalizeEol(MIND_PROMPT_SECTION))
    console.log('[Settings] Migrated globalSystemPrompt — upgraded legacy mind section to mind-wiki rules')
    return true
  }
  if (prompt.includes('{{mind.md}}')) return false
  data.globalSystemPrompt = prompt.trimEnd() + MIND_PROMPT_SECTION
  console.log('[Settings] Migrated globalSystemPrompt — backfilled {{mind.md}} injection')
  return true
}
