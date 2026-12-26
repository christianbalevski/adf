import { basename, isAbsolute } from 'node:path'
import type { AgentConfig } from '../../../shared/types/adf-v02.types'
import type { UncheckedAgentFile } from '../../../shared/types/host-bindings.types'
import { cleanText } from '../../../shared/utils/review-text'
import { listAdfFilesCached } from '../../utils/adf-file-scan'
import { canonicalizePath } from '../../utils/tracked-paths'
import { maxDepthOf, peekBootStatusCachedAsync, storedDirs } from '../tracked-dirs'
import type { DaemonRouteContext } from './index'

/** The agent files the owner's lists go through (/host-bindings, /mcp-access, /agents/review). */
export interface AgentFile {
  config: AgentConfig
  filePath: string
}

export interface AgentFiles {
  agents: AgentFile[]
  unchecked: UncheckedAgentFile[]
}

export const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export function agentFileLister({ runtime, options }: Pick<DaemonRouteContext, 'runtime' | 'options'>): (only?: string) => Promise<AgentFiles> {
  const settings = options.settingsStore
  /**
   * Every agent file here: loaded agents and open documents as they are now,
   * the others as saved. With `only`, a path: at most that one, and no other is read.
   */
  return async (only) => {
    const wanted = only === undefined ? null : canonicalizePath(only)
    const files = new Map<string, AgentFile>()
    const unchecked: UncheckedAgentFile[] = []
    const seen = new Set<string>()
    /** A file that cannot be read is named, and hides no other one. */
    const add = async (filePath: string, read: () => unknown): Promise<void> => {
      const canonical = canonicalizePath(filePath)
      if (seen.has(canonical) || (wanted !== null && canonical !== wanted)) return
      seen.add(canonical)
      try {
        const config = await read() as AgentConfig | null | undefined
        if (!config || typeof config.id !== 'string' || !config.id || typeof config.name !== 'string') throw new Error('The file holds no agent config.')
        files.set(canonical, { config, filePath })
      } catch (err) {
        unchecked.push({ filePath, reason: reasonOf(err) })
      }
    }
    for (const a of runtime.listLiveAgents()) await add(a.filePath, () => a.getConfig?.() ?? a.workspace.getAgentConfig())
    const saved: string[] = []
    for (const d of runtime.listOpenDocuments()) {
      // A document that waits for its password has no config yet; its file does.
      if (d.needsPassword) saved.push(d.filePath)
      else await add(d.filePath, () => runtime.getAgentConfig(d.agentId).config)
    }
    const found = () => wanted !== null && seen.size > 0
    if (!found()) for (const root of settings ? storedDirs(settings) : []) saved.push(...await listAdfFilesCached(root, maxDepthOf(settings!)))
    // Named as it is listed: the other paths need no look at the disk.
    for (const filePath of only !== undefined && saved.includes(only) ? [only] : saved) {
      if (found()) break
      await add(filePath, async () => {
        const { config, error } = await peekBootStatusCachedAsync(filePath)
        if (!config && error) throw new Error(error)
        return config
      })
    }
    return { agents: [...files.values()], unchecked }
  }
}

/** All of them, or the one that answers to `wanted`: a full path, an id or a name. */
export function pickAgentFiles(all: AgentFiles, wanted: string | null | undefined): AgentFiles | { status: 404 | 409; error: string; code?: string } {
  if (!wanted) return all
  // A full path names one file. An id or a name can be claimed by another file: never guess.
  const path = isAbsolute(wanted) ? canonicalizePath(wanted) : null
  const agents = all.agents.filter(a => (path ? canonicalizePath(a.filePath) === path : a.config.id === wanted || a.config.name === wanted))
  const unchecked = all.unchecked.filter(u => (path ? canonicalizePath(u.filePath) === path : basename(u.filePath, '.adf') === wanted))
  if (agents.length + unchecked.length === 0) return { status: 404, error: `Unknown agent "${wanted}"`, code: 'not_found' }
  if (agents.length + unchecked.length > 1) {
    return {
      status: 409,
      error: [
        `More than one agent file answers to "${cleanText(wanted)}". Name the file with its full path:`,
        ...agents.map(a => `  ${cleanText(a.filePath)} (${cleanText(a.config.name)}, id ${cleanText(a.config.id)})`),
        ...unchecked.map(u => `  ${cleanText(u.filePath)} (could not be checked)`),
      ].join('\n'),
      code: 'ambiguous_agent',
    }
  }
  return { agents, unchecked }
}
