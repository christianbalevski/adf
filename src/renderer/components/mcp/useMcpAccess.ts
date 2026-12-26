import { useState } from 'react'
import type { AdfApi } from '../../../preload/api'
import type { McpAccessList, McpAccessRow } from '../../../shared/types/mcp-access.types'
import { usePollWhenVisible } from '../../hooks/usePollWhenVisible'

export type McpAccessApi = Pick<AdfApi, 'listMcpAccess' | 'setMcpAccess'>

export const ACCESS_POLL_MS = 5_000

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

/** The uses that need the owner's answer, or have it. A failed read keeps the last ones, with `error`. */
export function useMcpAccess(api: McpAccessApi | undefined, { agent, everyMs = ACCESS_POLL_MS, enabled = true, status }: Options = {}) {
  const [listed, setListed] = useState<McpAccessList | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = async (): Promise<void> => {
    if (!api) return
    try {
      setListed(await api.listMcpAccess(agent ? { agent } : undefined))
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }
  usePollWhenVisible(() => { void load() }, everyMs, { enabled: enabled && !!api, restartOn: status })
  return { rows: (listed?.servers ?? []).filter(r => r.state !== 'not_needed'), unchecked: listed?.unchecked ?? [], error, load }
}
