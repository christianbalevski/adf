/**
 * Text from an .adf file as a review shows it. The file is untrusted: its text
 * must not hide characters, move other text, or pass for another entry.
 * For display only. Match and store the original values.
 */
import type { AgentConfigSummary, ReviewIdentitySummary } from '../types/ipc.types'

/**
 * Characters that are invisible, blank, or act on the text around them. By
 * property, so later additions to Unicode are covered. U+2800 (blank braille)
 * has no such property, and a space other than U+0020 can look like nothing.
 */
const UNSAFE = String.raw`[\p{Default_Ignorable_Code_Point}\p{C}\p{Zl}\p{Zp}\u2800]|(?! )\p{Zs}`
/** Scripts whose spelling uses joiners. A joiner in Latin text does nothing. */
const JOINING = `(?=[\\p{L}\\p{M}])[${['Arab', 'Syrc', 'Mand', 'Nkoo', 'Mong', 'Deva', 'Beng', 'Guru', 'Gujr', 'Orya', 'Taml', 'Telu', 'Knda', 'Mlym', 'Sinh', 'Khmr', 'Mymr', 'Tibt', 'Bali', 'Java']
  .map((script) => `\\p{Script=${script}}`).join('')}]`
/** Invisible characters that belong to the letter or emoji before them. One each: a second one hides something. */
const PART_OF_TEXT = [
  // A joiner or non-joiner between two letters.
  `(?<=${JOINING})[\\u200C\\u200D](?=${JOINING})`,
  // A joined emoji.
  String.raw`(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F])\u200D(?=\p{Extended_Pictographic})`,
  // Emoji or text style, and keycaps.
  String.raw`(?<=\p{Extended_Pictographic})[\uFE0E\uFE0F]|(?<=[0-9#*])\uFE0F(?=\u20E3)`,
  // Variants of Han and Mongolian letters.
  String.raw`(?<=\p{Script=Han})[\uFE00-\uFE02\u{E0100}-\u{E01EF}]|(?<=\p{Script=Mongolian})[\u180B-\u180D\u180F]`,
].join('|')
const FILTER = new RegExp(`(${PART_OF_TEXT})|${UNSAFE}`, 'gu')
const MAX_FILE_TEXT = 80
const MAX_COMMAND = 200

/** The filter alone, for text that must stay whole, such as a path or instructions. */
export function cleanText(value: string): string {
  // The wide space of Chinese and Japanese text.
  return value.replaceAll('\u3000', ' ').replace(FILTER, (_char, kept?: string) => kept ?? '\uFFFD')
}

/** The filter for text that must also stay exact: each such character is written out as \\u{…}. */
export function writeOut(value: string): string {
  return value.replaceAll('\u3000', ' ').replace(FILTER, (char, kept?: string) => kept ?? `\\u{${char.codePointAt(0)!.toString(16)}}`)
}

/** Filtered and shortened. A long text keeps its start and its end. */
export function fileText(value: string): { text: string; shortenedFrom?: number } {
  const chars = [...value]
  if (chars.length <= MAX_FILE_TEXT) return { text: cleanText(value) }
  const shown = [...chars.slice(0, 50), '…', ...chars.slice(-(MAX_FILE_TEXT - 51))].join('')
  return { text: cleanText(shown), shortenedFrom: chars.length }
}

/** One text, with a note when it was shortened. */
export function shownText(value: string): string {
  const { text, shortenedFrom } = fileText(value)
  return shortenedFrom === undefined ? text : `${text} (shortened, ${shortenedFrom} characters)`
}

/** Prose may have line breaks: they become spaces. */
export function shownProse(value: string): string {
  return shownText(value.replace(/[\r\n\t ]+/g, ' ').trim())
}

/** The same key for texts a reader cannot tell apart: the filter keeps some invisible characters, HTML joins spaces, and fonts join composed letters. */
export const look = (shown: string): string => shown.replace(/\p{Default_Ignorable_Code_Point}/gu, '').normalize('NFC').replace(/\s+/g, ' ').trim()

/** The middle of `chars` left out, so that `max` remain. */
function middleCut(chars: string[], max: number): string {
  if (chars.length <= max) return chars.join('')
  const end = Math.floor((max - 1) / 2)
  return [...chars.slice(0, max - 1 - end), '…', ...chars.slice(-end)].join('')
}

/**
 * An absolute path from the file, where it leads: without `.`, `..` and extra
 * slashes. A long one keeps its last three folders. `up` says the file writes
 * it with `..`, which can also go above the root.
 */
export function shownPath(value: string): { text: string; shortenedFrom?: number; up?: 'inside' | 'above-root' } {
  const folders: string[] = []
  let up: 'inside' | 'above-root' | undefined
  for (const part of value.split('/')) {
    if (part === '' || part === '.') continue
    if (part !== '..') { folders.push(part); continue }
    if (folders.pop() === undefined) up = 'above-root'
    else up ??= 'inside'
  }
  const whole = [...`/${folders.join('/')}`]
  const rest = up ? { up } : {}
  if (whole.length <= MAX_FILE_TEXT) return { text: cleanText(whole.join('')), ...rest }
  const last = folders.slice(-3).map((folder) => `/${middleCut([...folder], 24)}`).join('')
  const before = [...folders.slice(0, -3).map((folder) => `/${folder}`).join('')]
  const room = MAX_FILE_TEXT - [...last].length
  const start = before.length <= room ? before.join('') : [...before.slice(0, Math.max(0, room - 1)), '…'].join('')
  return { text: cleanText(start + last), shortenedFrom: whole.length, ...rest }
}

/** One text of the file about a program it starts. A long one keeps its start and its end, unless `whole`. */
export function shownLine(value: string, whole = false): { text: string; shortenedFrom?: number } {
  const chars = [...value]
  if (whole || chars.length <= MAX_COMMAND) return { text: cleanText(value) }
  return { text: cleanText(middleCut(chars, MAX_COMMAND)), shortenedFrom: chars.length }
}

/** A command line from the file. An argument with a space or a quote is quoted. */
export function shownCommand(command: string[], whole = false): { text: string; shortenedFrom?: number } {
  return shownLine(command.map((part) => /^[^\s"']+$/.test(part) ? part : `"${part.replaceAll('"', '\\"')}"`).join(' '), whole)
}

/** Texts shown side by side. Different ones that look the same get a number in front, where a narrow column keeps it. */
export function shownNames(values: string[]): string[] {
  const alike = new Map<string, Set<string>>()
  for (const value of values) {
    const key = look(shownText(value))
    alike.set(key, (alike.get(key) ?? new Set()).add(value))
  }
  return values.map((value) => {
    const shown = shownText(value)
    const same = [...alike.get(look(shown))!]
    return same.length === 1 ? shown : `[${same.indexOf(value) + 1} of ${same.length} look-alikes] ${shown}`
  })
}

/** For names joined with commas: one that contains list punctuation is quoted, so it cannot pass for two entries. */
export function shownList(values: string[]): string[] {
  const names = shownNames(values)
  return names.map((name, i) => /[,()[\]"]/.test(values[i]) ? JSON.stringify(name) : name)
}

/** A value of the file that should be text. A file may leave it out, or have something else there. */
const textOr = (value: unknown, none = ''): string => (typeof value === 'string' && value ? value : none)

/**
 * The summary with its file text made safe to show. The provider entry keeps
 * its original IDs, because a dialog looks them up: pass them to shownText.
 */
export function shownSummary(summary: AgentConfigSummary): AgentConfigSummary {
  const tools = shownList(summary.tools.map((t) => textOr(t.name, 'unnamed')))
  const servers = shownList(summary.mcpServers.map((s) => textOr(s.name, 'unnamed')))
  // The folder dialog names a server by its package.
  const packages = shownList(summary.mcpServers.map((s) => textOr(s.npmPackage || s.pypiPackage)))
  const triggers = shownList(summary.triggers.map((t) => textOr(t.type, 'unnamed')))
  const bindings = summary.hostBindings && shownList(summary.hostBindings.map((b) => textOr(b.id, 'unnamed')))
  const ws = summary.network.wsConnections
  const wsUrls = shownList(ws.map((c) => textOr(c.url, 'no address')))
  const wsDids = shownList(ws.map((c) => textOr(c.did)))
  const tables = shownList(summary.security.tableProtections.map((p) => textOr(p.table, 'unnamed')))
  const { agentDid, fileOwnerDid } = summary.identity
  return {
    ...summary,
    name: shownText(textOr(summary.name, 'unnamed')),
    description: shownProse(textOr(summary.description)),
    identity: { ...summary.identity, agentDid: agentDid && shownText(agentDid), fileOwnerDid: fileOwnerDid && shownText(fileOwnerDid) },
    tools: summary.tools.map((t, i) => ({ ...t, name: tools[i] })),
    mcpServers: summary.mcpServers.map((s, i) => ({
      ...s,
      name: servers[i],
      ...(s.npmPackage ? { npmPackage: packages[i] } : s.pypiPackage ? { pypiPackage: packages[i] } : {}),
    })),
    ...(bindings ? { hostBindings: summary.hostBindings!.map((b, i) => ({ ...b, id: bindings[i] })) } : {}),
    triggers: summary.triggers.map((t, i) => ({ ...t, type: triggers[i] })),
    messaging: { ...summary.messaging, mode: shownText(textOr(summary.messaging.mode)) },
    network: {
      ...summary.network,
      wsConnections: ws.map((c, i) => ({ ...c, url: wsUrls[i], ...(c.did === undefined ? {} : { did: wsDids[i] }) })),
      adapters: shownList(summary.network.adapters),
    },
    security: { ...summary.security, tableProtections: summary.security.tableProtections.map((p, i) => ({ ...p, table: tables[i] })) },
    ...(summary.computeTargets ? { computeTargets: numberUnresolved(summary.computeTargets) } : {}),
  }
}

/** The daemon already filtered these. IDs are unique in the file, so two that read the same are different. */
function numberUnresolved(targets: NonNullable<AgentConfigSummary['computeTargets']>): NonNullable<AgentConfigSummary['computeTargets']> {
  const key = (t: (typeof targets)[number]) => look(`${t.name}\n${t.folder ?? ''}`)
  const total = new Map<string, number>()
  for (const t of targets) if (t.nameFromFile) total.set(key(t), (total.get(key(t)) ?? 0) + 1)
  const seen = new Map<string, number>()
  return targets.map((t) => {
    const count = total.get(key(t)) ?? 0
    if (!t.nameFromFile || count < 2) return t
    const n = (seen.get(key(t)) ?? 0) + 1
    seen.set(key(t), n)
    return { ...t, detail: `${n} of ${count} look-alikes. ${t.detail}` }
  })
}

/** What claiming does to the agent, for the owner to read before accepting. */
export function claimEffect(identity: ReviewIdentitySummary, template = false): string {
  if (template) return 'Claiming gives this template a fresh identity under your ownership. Agents you create from it never carry its identity or history.'
  return identity.scenario === 'unclaimed'
    ? 'Claiming mints a brand-new identity for this agent under your ownership. Its files and memory come along as they are.'
    : 'Claiming gives this agent a fresh identity under your ownership. Its files, memory, and history are kept, and its previous identity is recorded as provenance.'
}

/** What claiming does to stored credentials that are locked here, or null when none are. */
export function claimCredentialsEffect(identity: ReviewIdentitySummary): string | null {
  if (!identity.credentialsLocked) return null
  return identity.sharePasswordSet
    ? 'Its stored credentials stay locked until you enter the sender\'s password in the Identity panel of ADF Studio.'
    : 'Any stored credentials are sealed to the previous owner without a share password, so they can\'t be recovered: claiming clears them. Re-enter API keys afterward if the agent needs them.'
}

/** For a terminal client, which has no way to enter the password of an agent file. */
export const FILE_PASSWORD_TEXT = 'It is protected with a file password. Open it in ADF Studio and enter the password there.'

/** A reviewed agent whose identity only the owner key can check, while that key is not readable. */
export const OWNER_LOCKED_TEXT = 'Unlock the owner identity first (adf identity unlock, or adf identity restore): only its key can check that this is the agent you reviewed. If the agent is set to autostart, it then starts by itself.'

/** The same in one line, where the full text is a tooltip. */
export const OWNER_LOCKED_SHORT_TEXT = 'Waits for the owner identity to be unlocked.'

/** Both, as the lines a terminal review shows. None when accepting makes no claim. */
export function claimLines(identity: ReviewIdentitySummary | undefined, template = false): string[] {
  if (!identity || !(template || identity.needsClaim)) return []
  return [claimEffect(identity, template), claimCredentialsEffect(identity), !template && identity.filePasswordProtected ? FILE_PASSWORD_TEXT : null].filter((line) => line !== null)
}
