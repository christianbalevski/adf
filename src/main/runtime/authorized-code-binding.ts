/**
 * Which tool calls make authorized code run.
 *
 * An authorized file runs with the owner's authority, so whoever decides THAT
 * it runs wields that authority as much as whoever wrote it. The agent may not
 * decide alone: a tool call from the agent's loop, its unauthorized code or its
 * shell that names an authorized file as code to run — now (`sys_lambda`) or
 * later (a `sys_set_timer` lambda, a `ws_connect` handler) — goes to the owner
 * for approval, exactly like a call to a restricted tool. Authorized code and
 * the owner's own surfaces (config triggers, Studio timers) already hold that
 * authority and are not asked.
 *
 * Checked when the call is made, not when the code later fires: a fire-time
 * check cannot tell a timer the owner set from one the agent set, because a
 * timer row records no author.
 */

import type { AdfWorkspace } from '../adf/adf-workspace'

/** The input field each tool reads as code to run. */
const CODE_FIELDS: Readonly<Record<string, string>> = {
  sys_lambda: 'source',
  sys_set_timer: 'lambda',
  ws_connect: 'lambda',
}

/**
 * The authorized file `tool` would run or schedule given `input`, or null when
 * the call names no authorized code.
 */
export function authorizedCodeIn(
  tool: string,
  input: unknown,
  workspace: Pick<AdfWorkspace, 'isFileAuthorized'>
): string | null {
  const field = CODE_FIELDS[tool]
  if (!field || !input || typeof input !== 'object') return null
  const ref = (input as Record<string, unknown>)[field]
  return typeof ref === 'string' && ref ? authorizedFileOf(ref, workspace) : null
}

/**
 * The authorized file a code reference names, or null. The runners read a
 * reference in slightly different ways (`path`, `path:fn`, `./path.sh`), so
 * every reading is checked: a reference cannot pass here under one reading
 * and run authorized under another.
 */
export function authorizedFileOf(ref: string, workspace: Pick<AdfWorkspace, 'isFileAuthorized'>): string | null {
  const paths = new Set<string>()
  for (const r of [ref, ref.replace(/^\.\//, '')]) {
    paths.add(r)
    const colon = r.lastIndexOf(':')
    if (colon > 0) paths.add(r.slice(0, colon))
  }
  for (const path of paths) {
    // A failed read is not authorized here, as it is not in the runners.
    try { if (workspace.isFileAuthorized(path)) return path } catch { /* not authorized */ }
  }
  return null
}
