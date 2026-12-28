import { expect } from 'vitest'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { IPC } from '../../../src/shared/constants/ipc-channels'
import { appSettings, storedKeys } from '../harness/checks'
import { IDENTITY, LEGACY_SECRET } from '../harness/fixtures'
import type { Scenario } from '../harness/scenario'
import { OWNER_PHRASE } from '../harness/secrets'

/**
 * Identity: the renderer's calls in Settings → Identity (IdentityTab,
 * IdentityRestoreBanner) and in the agent's Identity panel (IdentityPanel).
 */

/** What Studio answers for a secret that stays on the remote daemon's machine. */
const STORED_THERE = (address: string) => `Stored on ${address}.`
const CHANGED_THERE = /^The owner identity of a remote ADF daemon is changed on its machine: .* Studio does not send a seed phrase to another machine\.$/

/**
 * What the keystore list says of an agent's own keys. The entries are compared
 * exactly: a field more could be the value.
 */
const KEY_ENTRIES = [
  { purpose: 'crypto:envelope:identity', encrypted: false, code_access: false },
  { purpose: 'crypto:envelope:credentials', encrypted: false, code_access: false },
  { purpose: 'crypto:signing:private_key', encrypted: true, code_access: false },
  { purpose: 'crypto:signing:public_key', encrypted: false, code_access: false },
]

/**
 * The owner panel, "Back up seed phrase" (reveal) and its confirmation. With
 * no agent file open, the agent panel's calls answer as with no workspace.
 */
export const ownerIdentityScenario: Scenario = {
  name: 'owner-identity',
  description: 'Settings → Identity: status, back up the seed phrase, confirm, status again; the agent panel with no file open.',
  fixtures: [],
  quietMs: 500,
  reveals: (remote) => (remote ? [] : [[IPC.IDENTITY_OWNER_REVEAL_MNEMONIC, OWNER_PHRASE]]),
  async run(ctx) {
    const { ownerDid, runtimeDid } = IDENTITY
    expect(await ctx.invoke(IPC.IDENTITY_OWNER_STATUS)).toMatchObject({ ownerDid, runtimeDid, hasMnemonic: !ctx.remote, mnemonicLocked: false, restoreRequired: false, backupConfirmed: false })
    if (ctx.remote) {
      expect(await ctx.invoke(IPC.IDENTITY_OWNER_REVEAL_MNEMONIC)).toMatchObject({ mnemonic: null, reason: expect.stringContaining('never sends its owner seed phrase to another machine') })
      expect(await ctx.refused(IPC.IDENTITY_OWNER_CONFIRM_BACKUP)).toMatchObject({ error: expect.stringMatching(CHANGED_THERE) })
    } else {
      expect(await ctx.invoke(IPC.IDENTITY_OWNER_REVEAL_MNEMONIC)).toMatchObject({ mnemonic: OWNER_PHRASE })
      await ctx.invoke(IPC.IDENTITY_OWNER_CONFIRM_BACKUP)
    }
    expect(await ctx.invoke(IPC.IDENTITY_OWNER_STATUS)).toMatchObject({ ownerDid, runtimeDid, backupConfirmed: !ctx.remote })
    // IdentityPanel.refresh() with no file open.
    expect(await ctx.invoke(IPC.IDENTITY_GET_DID)).toMatchObject({ did: null })
    expect(await ctx.invoke(IPC.IDENTITY_LIST_ENTRIES)).toMatchObject({ entries: [] })
    expect(await ctx.invoke(IPC.IDENTITY_PASSWORD_CHECK)).toMatchObject({ needsPassword: false })
    expect(await ctx.invoke(IPC.IDENTITY_ATTESTATIONS_GET)).toMatchObject({ attestations: [] })
    expect(await ctx.refused(IPC.IDENTITY_ENVELOPE_STATUS)).toMatchObject({ error: 'No ADF open' })
    expect(await ctx.invoke(IPC.IDENTITY_REVEAL, { purpose: 'app:token' })).toMatchObject({ value: null })
  },
  check(run, ctx) {
    expect(appSettings(run)).toMatchObject({ ownerDid: IDENTITY.ownerDid, runtimeDid: IDENTITY.runtimeDid })
    expect(appSettings(run).ownerSeedBackupConfirmed ?? false).toBe(!ctx.remote)
  },
}

/**
 * The agent's Identity panel on a running agent. The agent is not stopped:
 * the stop is not this scenario's subject.
 */
export const agentKeystoreScenario: Scenario = {
  name: 'agent-keystore',
  description: 'Open and start agent-1 (start_in_state idle: no startup turn); in its Identity panel add app:token, reveal, replace, code access, list, delete.',
  fixtures: [{ name: 'agent-1' }],
  quietMs: 1000,
  reveals: (remote) => (remote ? [] : [[IPC.IDENTITY_REVEAL, 'token-1'], [IPC.IDENTITY_GET, 'token-2']]),
  held: ['agent-1'],
  async run(ctx) {
    const { filePath } = ctx.agent('agent-1')
    const purpose = 'app:token'
    await ctx.invoke(IPC.FILE_OPEN, { filePath })
    await ctx.invoke(IPC.AGENT_START, { filePath, hasUserMessage: false })
    expect(await ctx.invoke(IPC.IDENTITY_PASSWORD_CHECK)).toMatchObject({ needsPassword: false })
    await ctx.invoke(IPC.IDENTITY_SET, { purpose, value: 'token-1' })
    expect(await ctx.invoke(IPC.IDENTITY_REVEAL, { purpose })).toMatchObject(ctx.remote ? { value: null, reason: STORED_THERE(ctx.remoteAddress) } : { value: 'token-1' })
    // Key material is never revealed, in either mode: the panel shows why.
    expect(await ctx.invoke(IPC.IDENTITY_REVEAL, { purpose: 'crypto:signing:private_key' })).toMatchObject({ value: null, reason: 'Signing keys and other key material can\'t be revealed.' })
    expect(await ctx.invoke(IPC.IDENTITY_GET, { purpose: 'crypto:signing:private_key' })).toBeNull()
    await ctx.invoke(IPC.IDENTITY_SET, { purpose, value: 'token-2' })
    expect(await ctx.invoke(IPC.IDENTITY_GET, { purpose })).toBe(ctx.remote ? '__redacted__' : 'token-2')
    await ctx.invoke(IPC.IDENTITY_SET_CODE_ACCESS, { purpose, codeAccess: true })
    expect(await ctx.invoke(IPC.IDENTITY_LIST_ENTRIES)).toEqual({ entries: [...KEY_ENTRIES, { purpose, encrypted: true, code_access: true }] })
    expect(await ctx.invoke(IPC.IDENTITY_LIST, { prefix: 'app:' })).toEqual([purpose])
    await ctx.invoke(IPC.IDENTITY_DELETE, { purpose })
    expect(await ctx.invoke(IPC.IDENTITY_LIST, { prefix: 'app:' })).toEqual([])
    expect(await ctx.invoke(IPC.IDENTITY_GET, { purpose })).toBeNull()
  },
  check(run) {
    expect(storedKeys(run, 'agent-1')).not.toHaveProperty('app:token')
  },
}

/**
 * The owner's own legacy whole-file-password file. Unlock converts it
 * (envelope-actions.ts convertOwnLegacyPassword): the password is removed,
 * keys and envelopes are minted, and the same password becomes the
 * credentials envelope's share password.
 */
export const legacyPasswordUnlockScenario: Scenario = {
  name: 'legacy-password-unlock',
  description: 'Open agent-1 (legacy whole-file password), unlock with a wrong then the right password: converted to envelopes.',
  fixtures: [{ name: 'agent-1', legacyPassword: 'legacy-pw-1' }],
  quietMs: 500,
  reveals: (remote) => (remote ? [] : [[IPC.IDENTITY_REVEAL, LEGACY_SECRET]]),
  async run(ctx) {
    const { filePath } = ctx.agent('agent-1')
    expect(await ctx.invoke(IPC.FILE_OPEN, { filePath })).toMatchObject({ needsPassword: true })
    expect(await ctx.invoke(IPC.IDENTITY_PASSWORD_CHECK)).toMatchObject({ needsPassword: true })
    expect(await ctx.refused(IPC.IDENTITY_PASSWORD_UNLOCK, { password: 'wrong-password' })).toMatchObject({ error: 'Wrong password' })
    expect(await ctx.invoke(IPC.IDENTITY_PASSWORD_UNLOCK, { password: 'legacy-pw-1' })).toMatchObject({ converted: true })
    expect(await ctx.invoke(IPC.IDENTITY_PASSWORD_CHECK)).toMatchObject({ needsPassword: false })
    expect(await ctx.invoke(IPC.IDENTITY_ENVELOPE_STATUS)).toMatchObject({ identity: 'unlocked', credentials: 'unlocked', sharePasswordSet: true })
    // The value stored under the old password is still readable.
    expect(await ctx.invoke(IPC.IDENTITY_REVEAL, { purpose: 'app:token' })).toMatchObject(ctx.remote ? { value: null, reason: STORED_THERE(ctx.remoteAddress) } : { value: 'legacy-secret' })
    expect(await ctx.invoke(IPC.IDENTITY_LIST_ENTRIES)).toEqual({ entries: [{ purpose: 'app:token', encrypted: true, code_access: false }, ...KEY_ENTRIES] })
  },
  check(run) {
    expect(storedKeys(run, 'agent-1')).toMatchObject({ 'app:token': 'env:credentials', 'crypto:signing:private_key': 'env:identity', 'crypto:signing:public_key': 'plain' })
  },
}

/** Restore identity with the phrase of the owner on record (`expectedOwnerDid`), then phrases that are refused before anything changes. */
export const ownerImportScenario: Scenario = {
  name: 'owner-import',
  description: 'Restore the owner identity with its own phrase; a restore with another phrase is refused; status.',
  fixtures: [],
  quietMs: 500,
  async run(ctx) {
    const { ownerDid, runtimeDid } = IDENTITY
    const other = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
    if (ctx.remote) {
      for (const args of [[OWNER_PHRASE, ownerDid], [other, ownerDid], ['not a phrase']]) {
        expect(await ctx.refused(IPC.IDENTITY_OWNER_IMPORT, ...args)).toMatchObject({ error: expect.stringMatching(CHANGED_THERE) })
      }
    } else {
      expect(await ctx.invoke(IPC.IDENTITY_OWNER_IMPORT, OWNER_PHRASE, ownerDid)).toMatchObject({ ownerDid, failures: [] })
      expect(await ctx.refused(IPC.IDENTITY_OWNER_IMPORT, other, ownerDid)).toMatchObject({ error: expect.stringMatching(new RegExp(`^That phrase belongs to did:key:\\w+, not this machine's owner ${ownerDid}\\.`)) })
      expect(await ctx.refused(IPC.IDENTITY_OWNER_IMPORT, 'not a phrase')).toMatchObject({ error: 'Invalid mnemonic phrase' })
    }
    expect(await ctx.invoke(IPC.IDENTITY_OWNER_STATUS)).toMatchObject({ ownerDid, runtimeDid, hasMnemonic: !ctx.remote, restoreRequired: false, backupConfirmed: !ctx.remote })
  },
  check(run) {
    expect(appSettings(run)).toMatchObject({ ownerDid: IDENTITY.ownerDid, runtimeDid: IDENTITY.runtimeDid })
  },
}

/** Claim an accepted agent of another owner (fresh identity), start it, then store a value: the write survives the claim. */
export const agentClaimScenario: Scenario = {
  name: 'agent-claim',
  description: 'Open agent-1, which has the keys of another owner; claim and start it; store app:token and reveal it; DID and attestations.',
  fixtures: [{ name: 'agent-1' }],
  quietMs: 1000,
  reveals: (remote) => (remote ? [] : [[IPC.IDENTITY_REVEAL, 'after-claim']]),
  held: ['agent-1'],
  async run(ctx) {
    const { filePath } = ctx.agent('agent-1')
    const ws = AdfWorkspace.open(filePath)
    try {
      ws.generateIdentityKeys(null)
      ws.setMeta('adf_owner_did', 'did:key:z6MkforeignOwnerForTheW1dClaimScenario000000000', 'readonly')
    } finally {
      ws.close()
    }
    await ctx.invoke(IPC.FILE_OPEN, { filePath })
    const before = await ctx.invoke<{ did: string }>(IPC.IDENTITY_GET_DID)
    expect(await ctx.invoke(IPC.FILE_CLAIM_CHECK)).toMatchObject({ reviewed: true, changes: [expect.any(String)] })
    expect(await ctx.invoke(IPC.FILE_CLAIM, { expectedPath: filePath })).toMatchObject({ success: true, changes: [expect.any(String)] })
    await ctx.invoke(IPC.AGENT_START, { filePath, hasUserMessage: false })
    const { did } = await ctx.invoke<{ did: string }>(IPC.IDENTITY_GET_DID)
    expect(did).toMatch(/^did:key:/)
    expect(did).not.toBe(before.did)
    await ctx.invoke(IPC.IDENTITY_SET, { purpose: 'app:token', value: 'after-claim' })
    expect(await ctx.invoke(IPC.IDENTITY_REVEAL, { purpose: 'app:token' })).toMatchObject(ctx.remote ? { value: null, reason: STORED_THERE(ctx.remoteAddress) } : { value: 'after-claim' })
    expect(await ctx.invoke(IPC.IDENTITY_GET_DID)).toMatchObject({ did })
    expect(await ctx.invoke(IPC.IDENTITY_ATTESTATIONS_GET)).toMatchObject({ attestations: [
      { role: 'owner', issuer: IDENTITY.ownerDid, subject: did },
      { role: 'operator', issuer: IDENTITY.runtimeDid, subject: did },
      { role: 'clone', issuer: IDENTITY.ownerDid, subject: did, scope: before.did },
    ] })
  },
  check(run) {
    expect(storedKeys(run, 'agent-1')).toMatchObject({ 'app:token': 'env:credentials', 'crypto:signing:private_key': 'env:identity' })
  },
}

export const IDENTITY_SCENARIOS: readonly Scenario[] = [ownerIdentityScenario, agentKeystoreScenario, ownerImportScenario, agentClaimScenario, legacyPasswordUnlockScenario]
