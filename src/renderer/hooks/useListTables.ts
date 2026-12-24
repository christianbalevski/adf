import { useEffect, useRef } from 'react'
import { apiFor } from '../utils/runtime-api'

interface TablesResult { tables: Array<{ name: string; row_count: number }>; error?: string }

/**
 * Lists an agent file's tables while `enabled`, again when the file changes.
 * `onResult` gets null when a read starts, then its result; a read that is no
 * longer current reports nothing, and a failed one reports its error.
 */
export function useListTables(
  filePath: string,
  onResult: (result: TablesResult | null) => void,
  { enabled = true, runtimeId }: { enabled?: boolean; runtimeId?: string } = {},
): void {
  const report = useRef(onResult)
  report.current = onResult
  useEffect(() => {
    if (!enabled) return
    let current = true
    report.current(null)
    apiFor(runtimeId).listTables(filePath).then(
      (result) => { if (current) report.current(result) },
      (err: unknown) => { if (current) report.current({ tables: [], error: err instanceof Error ? err.message : String(err) }) },
    )
    return () => { current = false }
  }, [filePath, enabled, runtimeId])
}
