// The points an agent's loops really compact at: the daemon knows the model's
// context, which can be smaller than the threshold set for the loop.

import { useEffect, useState } from 'react'
import type { DaemonClient } from '../api/client'
import type { AgentConfig } from '../api/types'
import { useClient } from '../state/store'

export interface LoopThreshold {
  value: number
  /** The threshold set for the loop, when the model's context is too small for it. */
  loweredFrom?: number
}

/** By loop name; a loop the daemon cannot answer for is absent. */
export async function loadThresholds(client: DaemonClient, agentId: string, loops: string[]): Promise<Record<string, LoopThreshold>> {
  const read = await Promise.all(loops.map(async loop => {
    try {
      const { compactThreshold: value, compactThresholdLoweredFrom: loweredFrom } = await client.agentContext(agentId, loop, 0)
      return [loop, { value, ...(loweredFrom === undefined ? {} : { loweredFrom }) }] as const
    } catch {
      return null
    }
  }))
  return Object.fromEntries(read.filter(entry => entry !== null))
}

/** Read again when the model or a threshold of the config changes. Not read while `active` is false. */
export function useThresholds(agentId: string, config: AgentConfig | null | undefined, loops: string[], active = true): Record<string, LoopThreshold> {
  const client = useClient()
  const [thresholds, setThresholds] = useState<Record<string, LoopThreshold>>({})
  const key = active && config
    ? JSON.stringify([agentId, loops, config.model, config.context?.compact_threshold, (config.loops ?? []).map(l => [l.name, l.model, l.compact_threshold])])
    : null
  useEffect(() => {
    if (!key) return
    let current = true
    void loadThresholds(client, agentId, loops).then(read => { if (current) setThresholds(read) })
    return () => { current = false }
  }, [client, key])
  return thresholds
}
