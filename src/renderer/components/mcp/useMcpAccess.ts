import type { AdfApi } from '../../../preload/api'
import type { McpAccessRow } from '../../../shared/types/mcp-access.types'
import { usePolledRead } from '../../hooks/usePolledRead'

export type McpAccessApi = Pick<AdfApi, 'listMcpAccess' | 'setMcpAccess'>

/** A second press meant for what was there before must not answer what is there now. */
export const ANSWER_PAUSE_MS = 700

/** Saves the owner's answer. Allowing names the revision that was shown. Answers why it was not saved, or null. */
export async function setAccess(api: McpAccessApi, row: McpAccessRow, allowed: boolean): Promise<string | null> {
  const { agentId, filePath, serverName, revision } = row
  try {
    const result = await api.setMcpAccess({ agentId, filePath, serverName, allowed, ...(allowed && revision ? { revision } : {}) })
    return result.success ? null : result.error ?? 'The change was not saved.'
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

interface Options {
  /** The file of the one agent to read; all without it. */
  agent?: string
  everyMs?: number
  enabled?: boolean
  /** Read again at once when it changes. */
  status?: string
}

/** The uses that need the owner's answer, or have it. */
export function useMcpAccess(api: McpAccessApi | undefined, { agent, everyMs = 5_000, enabled, status }: Options = {}) {
  const { value, error, load } = usePolledRead(api && (() => api.listMcpAccess(agent ? { agent } : undefined)), everyMs, { enabled, restartOn: status })
  return { rows: (value?.servers ?? []).filter(r => r.state !== 'not_needed'), unchecked: value?.unchecked ?? [], error, load }
}
