/** Claiming an agent that the owner accepted before and that has the keys of a recorded previous owner. */
import type { AgentConfigSummary, ReviewIdentitySummary } from '../types/ipc.types'
import { deauthorizedText, listed } from './limited-access'
import { claimCredentialsEffect, claimEffect } from './review-text'

export const CLAIM_AGENT = 'Claim agent'
export const CLAIMED_TEXT = 'has a new identity under your ownership now'
export const NOTHING_TO_CLAIM = 'Nothing to claim: this agent has no keys of a recorded previous owner.'
export const CLAIM_NOT_REVIEWED_TEXT = 'This agent is not reviewed yet. Its review offers the claim.'
/** For a client that is newer than its daemon. */
export const CLAIM_OLDER_RUNTIME_TEXT = 'This runtime is older: it cannot claim an agent that is already accepted. Update it first.'

/** Why there is nothing to claim. */
export const nothingToClaim = (identity: ReviewIdentitySummary | undefined): string =>
  identity?.needsClaim === false ? 'Nothing to claim: this agent is yours.' : NOTHING_TO_CLAIM

/** What the claim changes, one sentence each. `lostCredentials`: those that nobody here can open. */
export function claimChanges(identity: ReviewIdentitySummary, file: { authorizedFiles: readonly string[]; lostCredentials: readonly string[] }): string[] {
  const changes = [claimEffect(identity)]
  if (file.authorizedFiles.length > 0) changes.push(deauthorizedText(file.authorizedFiles))
  if (file.lostCredentials.length > 0) changes.push(`Credentials deleted, because only the previous owner can open them: ${listed(file.lostCredentials)}`)
  const locked = identity.sharePasswordSet ? claimCredentialsEffect(identity) : null
  if (locked) changes.push(locked)
  if (identity.filePasswordProtected) changes.push('The file password is removed.')
  return changes
}

/** What a claim changes on an accepted agent, or nothing. `refusal`: why it cannot be claimed here or now. */
export function claimOffer({ reviewed, summary }: { reviewed: boolean; summary: Pick<AgentConfigSummary, 'identity' | 'claim'> }): { changes: string[]; refusal?: string } {
  if (!reviewed) return { changes: [], refusal: CLAIM_NOT_REVIEWED_TEXT }
  if (summary.identity?.needsClaim && !summary.claim) return { changes: [], refusal: CLAIM_OLDER_RUNTIME_TEXT }
  return summary.claim ?? { changes: [] }
}
