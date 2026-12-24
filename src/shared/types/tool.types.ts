export type ProtectionKind = 'file_protection' | 'meta_protection' | 'config_lock' | 'host_process'

/**
 * Structured detail attached to a denial caused by a data protection
 * (file read_only/no_delete, meta readonly/increment, config locks).
 * Protection-aware callers use it to start a HIL override approval;
 * denials without it are hard boundaries and never prompt.
 */
export interface ProtectionDenial {
  kind: ProtectionKind
  /** File path, meta key, or config dot-path that is protected; for host_process, the command. */
  target: string
  /** 'read_only' | 'no_delete' | 'readonly' | 'increment' | 'locked' | 'locked_fields' */
  level: string
  /**
   * Compact plain-English description of the requested operation, phrased as
   * the human-facing consequence (e.g. 'Delete notes.md — file is protected
   * (read_only)', 'Enable fs_delete — changing a locked setting'). Rendered as
   * the HIL approval title so a human sees WHAT they are approving, not raw
   * JSON. Every producer fills this from the sentence it already builds for the
   * rejection message.
   */
  description?: string
  /**
   * Set by a tool that binds each approval to the one request it asked about.
   * The approved run gets it back as `_protection_override` (in place of
   * `true`), and may then be asked about again if that request changed.
   */
  request?: string
}

/**
 * Whether a denial becomes a question to the owner. Authorized code passes
 * file, meta and config locks on its own, but starting a program on the
 * owner's computer is only ever the owner's to approve.
 */
export function asksOwner(protection: ProtectionDenial | undefined, authorized: boolean | undefined): protection is ProtectionDenial {
  return !!protection && (!authorized || protection.kind === 'host_process')
}

/** Arguments for the run a person approved after `protection` denied the call. */
export function withProtectionOverride(args: unknown, protection: ProtectionDenial | undefined): Record<string, unknown> {
  return { ...(args as Record<string, unknown> | undefined), _protection_override: protection?.request ?? true }
}

export interface ToolResult {
  content: string
  isError: boolean
  /** When true, the agent's current turn ends immediately after this tool result is submitted. */
  endTurn?: boolean
  /** Present when the error is a human-overridable protection denial. */
  protection?: ProtectionDenial
}

export interface ToolProviderFormat {
  name: string
  description: string
  input_schema: Record<string, unknown>
}
