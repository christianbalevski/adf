/** The built-in tables a shared copy may leave out one by one, in the order Share lists them. */
export const SHARE_OPTIONAL_TABLES = [
  'adf_loop', 'adf_audit', 'adf_inbox', 'adf_outbox', 'adf_tasks', 'adf_logs', 'adf_files', 'adf_timers', 'adf_peers',
] as const

/** Whether Share offers the table: the optional built-in ones and the agent's own, never config, meta or identity. */
export function isShareOptional(table: string): boolean {
  return (SHARE_OPTIONAL_TABLES as readonly string[]).includes(table) || !/^(adf_|sqlite_)/i.test(table)
}

/** Table names from an untrusted caller, or null when they are not a list of names. Absent is none. */
export function parseShareOmit(raw: unknown): string[] | null {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || !raw.every((name): name is string => typeof name === 'string' && name !== '')) return null
  return [...new Set(raw)]
}
