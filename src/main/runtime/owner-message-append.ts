/**
 * The owner's message to an agent that could not be started (unreviewed,
 * password-locked): written into its loop, so it is the next thing the agent
 * sees (POST /fleet/message).
 *
 * The write holds the agent's lease from the check to the end of the append:
 * another runtime that runs the file is its one writer (a row added beside it
 * gets no turn there, and could land between a tool_use and its result), and
 * it cannot start the agent while the row is written.
 */
import { AdfWorkspace } from '../adf/adf-workspace'
import type { AgentLeaseRegistry } from './agent-lease'

export async function appendOwnerMessageUnderLease(
  leases: AgentLeaseRegistry | null,
  filePath: string,
  text: string,
): Promise<{ ok: true; seq: number } | { ok: false; error: string }> {
  const releaseProbe = leases?.addHostedPathsProbe(() => [filePath])
  try {
    const lease = await leases?.acquire(filePath)
    if (lease && !lease.ok) return { ok: false, error: lease.message }
    const workspace = AdfWorkspace.open(filePath)
    let seq: number
    try {
      seq = workspace.appendToLoop('user', [{ type: 'text', text }])
    } finally {
      workspace.close()
    }
    return { ok: true, seq }
  } finally {
    if (releaseProbe) {
      releaseProbe()
      await leases?.reconcile()
    }
  }
}
