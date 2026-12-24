/**
 * Text from an .adf file as a review shows it. The file is untrusted: its text
 * must not hide characters, move other text, or pass for another entry.
 * For display only. Match and store the original values.
 */
import type { AgentConfigSummary } from '../types/ipc.types'

/**
 * Characters that are invisible, blank, or act on the text around them. By
 * property, so later additions to Unicode are covered. U+2800 (blank braille)
 * has no such property, and a space other than U+0020 can look like nothing.
 */
const UNSAFE_TEXT = /[\p{Default_Ignorable_Code_Point}\p{C}\p{Zl}\p{Zp}\u2800]|(?! )\p{Zs}/gu
const MAX_FILE_TEXT = 80

/** The filter alone, for text that must stay whole, such as a path or instructions. */
export function cleanText(value: string): string {
  return value.replace(UNSAFE_TEXT, '\uFFFD')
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

/** The same key for texts a reader cannot tell apart: HTML joins spaces, and fonts join composed letters. */
const look = (shown: string): string => shown.normalize('NFC').replace(/ +/g, ' ').trim()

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

/**
 * The summary with its file text made safe to show. The provider entry keeps
 * its original IDs, because a dialog looks them up: pass them to shownText.
 */
export function shownSummary(summary: AgentConfigSummary): AgentConfigSummary {
  const tools = shownList(summary.tools.map((t) => t.name))
  const servers = shownList(summary.mcpServers.map((s) => s.name))
  // The folder dialog names a server by its package.
  const packages = shownList(summary.mcpServers.map((s) => s.npmPackage || s.pypiPackage || ''))
  const triggers = shownList(summary.triggers.map((t) => t.type))
  const ws = summary.network.wsConnections
  const wsUrls = shownList(ws.map((c) => c.url))
  const wsDids = shownList(ws.map((c) => c.did ?? ''))
  const tables = shownList(summary.security.tableProtections.map((p) => p.table))
  const { agentDid, fileOwnerDid } = summary.identity
  return {
    ...summary,
    name: shownText(summary.name),
    description: shownProse(summary.description),
    identity: { ...summary.identity, agentDid: agentDid && shownText(agentDid), fileOwnerDid: fileOwnerDid && shownText(fileOwnerDid) },
    tools: summary.tools.map((t, i) => ({ ...t, name: tools[i] })),
    mcpServers: summary.mcpServers.map((s, i) => ({
      ...s,
      name: servers[i],
      ...(s.npmPackage ? { npmPackage: packages[i] } : s.pypiPackage ? { pypiPackage: packages[i] } : {}),
    })),
    triggers: summary.triggers.map((t, i) => ({ ...t, type: triggers[i] })),
    messaging: { ...summary.messaging, mode: shownText(summary.messaging.mode) },
    network: {
      ...summary.network,
      wsConnections: ws.map((c, i) => ({ ...c, url: wsUrls[i], ...(c.did === undefined ? {} : { did: wsDids[i] }) })),
      adapters: shownList(summary.network.adapters),
    },
    security: { ...summary.security, tableProtections: summary.security.tableProtections.map((p, i) => ({ ...p, table: tables[i] })) },
    ...(summary.computeTargets ? { computeTargets: numberUnresolved(summary.computeTargets) } : {}),
  }
}

/** The daemon already filtered these. IDs are unique in the file, so two that did not resolve and read the same are different. */
function numberUnresolved(targets: NonNullable<AgentConfigSummary['computeTargets']>): NonNullable<AgentConfigSummary['computeTargets']> {
  const isUnresolved = (t: (typeof targets)[number]) => t.nameFromFile === true && t.folder === undefined
  const total = new Map<string, number>()
  for (const t of targets.filter(isUnresolved)) total.set(look(t.name), (total.get(look(t.name)) ?? 0) + 1)
  const seen = new Map<string, number>()
  return targets.map((t) => {
    const count = total.get(look(t.name)) ?? 0
    if (!isUnresolved(t) || count < 2) return t
    const n = (seen.get(look(t.name)) ?? 0) + 1
    seen.set(look(t.name), n)
    return { ...t, detail: `${n} of ${count} look-alikes. ${t.detail}` }
  })
}
