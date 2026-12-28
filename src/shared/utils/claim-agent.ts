/** Claiming an agent that the owner accepted before and that still has the keys of a previous owner. */
import type { AgentConfigSummary, ReviewIdentitySummary } from '../types/ipc.types'
import { deauthorizedText, listed } from './limited-access'
import { claimCredentialsEffect, claimEffect } from './review-text'

export const CLAIM_AGENT = 'Claim agent'
export const CLAIMED_TEXT = 'has a new identity under your ownership now'
export const NOTHING_TO_CLAIM = 'Nothing to claim: this agent is yours.'
export const CLAIM_NOT_REVIEWED_TEXT = 'This agent is not reviewed yet. Its review offers the claim.'
/** For a client that is newer than its daemon. */
export const CLAIM_OLDER_RUNTIME_TEXT = 'This runtime is older: it cannot claim an agent that is already accepted. Update it first.'

/** What the claim changes, one sentence each. `lostCredentials`: those that nobody here can open. */
export function claimChanges(identity: ReviewIdentitySummary, file: { authorizedFiles: readonly string[]; lostCredentials: readonly string[] }): string[] {
  const changes = [claimEffect(identity)]
  if (file.authorizedFiles.length > 0) changes.push(deauthorizedText(file.authorizedFiles))
  if (file.lostCredentials.length > 0) changes.push(`Credentials deleted, because only the previous owner can open them: ${listed(file.lostCredentials)}`)
  const locked = identity.sharePasswordSet ? claimCredentialsEffect(identity) : null
  if (locked) changes.push(locked)
  if (identity.filePasswordProtected) changes.push('The file password is removed. The agent must be open in ADF Studio with this password entered.')
  return changes
}

/** What a claim changes on an accepted agent: nothing when it is the owner's. Or why it cannot be claimed here. */
export function claimOffer({ reviewed, summary }: { reviewed: boolean; summary: Pick<AgentConfigSummary, 'identity' | 'claim'> }): { changes: string[]; refusal?: string } {
  if (!reviewed) return { changes: [], refusal: CLAIM_NOT_REVIEWED_TEXT }
  if (summary.identity?.needsClaim && !summary.claim) return { changes: [], refusal: CLAIM_OLDER_RUNTIME_TEXT }
  return { changes: summary.claim?.changes ?? [] }
}
