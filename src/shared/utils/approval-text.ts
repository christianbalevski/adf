export interface ApprovalQuestion {
  /** Why the call waits. Undefined when the daemon does not say. */
  reason?: string
  /** What the owner is asked, for showing in full. */
  text?: string
}

/**
 * The question of an approval, from a stored row (an object or its JSON) or a
 * live event. A restricted call keeps the text in `description`, a protection
 * override in `protection.description`.
 */
export function approvalQuestion(meta: unknown): ApprovalQuestion {
  if (typeof meta === 'string') try { meta = JSON.parse(meta) } catch { return {} }
  if (!meta || typeof meta !== 'object') return {}
  const { reason, description, protection } = meta as {
    reason?: unknown; description?: unknown
    protection?: { kind?: unknown; target?: unknown; level?: unknown; description?: unknown } | null
  }
  const text = [description, protection?.description].find((t): t is string => typeof t === 'string' && t !== '')
    ?? (protection?.target ? `${String(protection.kind ?? '')} ${String(protection.target)} (${String(protection.level ?? '')})`.trim() : undefined)
  return { ...(typeof reason === 'string' ? { reason } : {}), ...(text ? { text } : {}) }
}

/** The text of `approvalQuestion` alone. */
export const approvalText = (meta: unknown): string | undefined => approvalQuestion(meta).text
