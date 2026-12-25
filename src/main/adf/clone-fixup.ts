/**
 * Clone fixup — the post-copy work that turns an exact .adf copy into
 * a proper child of its source (ADF_IDENTITY_SPEC D4/D11/D15).
 *
 * The FILE_CLONE flow copies the SQLite database, then clears whatever tables
 * the user deselected. That leaves lineage and provenance wrong in ways a
 * plain table wipe cannot fix:
 *
 *   - adf_parent_did is the SOURCE's parent, so the clone lands as a sibling
 *     (or as a root) in the fleet map instead of under the source.
 *   - A fresh identity appends the source's live DID to adf_did_history
 *     (generateIdentityKeys records "the previous DID"), so the clone would
 *     resolve as the source's continuation — and the inherited history already
 *     claims every DID the source ever rotated away from.
 *   - Inherited attestations are about the source DID; after re-keying they
 *     are foreign-subject certs that never verify.
 *   - A kept identity with deselected attestations has no owner/operator
 *     certs at all.
 *
 * Kept out of the IPC handler so it can run against a temp .adf in tests.
 * The caller snapshots the source reference BEFORE clearing any table (the
 * copy is the only place it can be read from once the source may be locked
 * or mid-rotation) and passes the owner keys it would use for any re-key.
 */

import { constants, existsSync, promises as fsp, renameSync, unlinkSync } from 'fs'
import { basename, dirname, join } from 'path'
import Database from 'better-sqlite3'
import { nanoid } from 'nanoid'
import { AdfWorkspace } from './adf-workspace'
import { ADF_LATEST_SCHEMA_VERSION, AdfDatabase, CLEAN_CLOSE_META_KEY } from './adf-database'
import { recordWrites, writeCopy, type RecordedWrites } from './agent-copy'
import { vecExtensionPath } from './vec-extension'
import type { AgentConfig } from '../../shared/types/adf-v02.types'
import { NETWORK_FILE, type NetworkRule } from '../../shared/utils/agent-network'
import { writeNetworkFile } from './network-file'
import type { KeySlotRecord } from '../crypto/envelope-crypto'
import {
  appendAdfAttestation,
  createAttestation,
  issueOwnerAttestation,
  retainAttestationsForSubject
} from '../services/attestation.service'
import { didToPublicKey, extractRawPublicKey, publicKeyToDid } from '../crypto/identity-crypto'

/** Lineage reference of the source, read from the byte copy before clearing. */
export interface CloneSourceRef {
  /** Source's live DID (adf_did) when well-formed, or null for a pre-identity file */
  did: string | null
  /** Canonical parent reference: the DID, else config.id (legacy fallback) */
  id: string
  /**
   * adf_did matches the DID derived from the source's own (plain) public key.
   * False when the key is password-protected or the meta row was tampered
   * with. adf_did is an unsigned index, so a bogus value may still be used as
   * the parent reference — but never as the scope of a cert WE sign.
   */
  didVerified: boolean
}

export interface CloneOwnerKeys {
  ownerDid: string
  ownerPrivateKey: Buffer | null
  runtimeDid?: string
  runtimePrivateKey?: Buffer | null
}

export interface CloneFixupOptions {
  /** Tables the user chose to keep (everything else was cleared/dropped). */
  selectedTables: Iterable<string>
  source: CloneSourceRef
  /** Local owner/runtime keys — sign the clone cert, re-issue owner certs. */
  keys: CloneOwnerKeys
  /**
   * Fresh-identity provisioning (envelopes + sealed keys + owner certs);
   * invoked only when adf_identity was NOT kept. In production this is
   * OwnerIdentityService.ensureWorkspaceIdentity.
   */
  provisionFreshIdentity: (workspace: AdfWorkspace) => void
}

export interface CloneFixupResult {
  did: string | null
  identity: 'fresh' | 'kept'
  /** A signed `clone` attestation (scope = source DID) was recorded */
  cloneAttested: boolean
  /** Inherited attestations about another subject that were removed */
  purgedAttestations: number
  /** Steps that were skipped (no owner key, locked keys, unverified source DID) */
  warnings: string[]
}

/**
 * DID derived from the signing public key row when it is readable without a
 * derived key: `plain` for unprotected AND envelope-sealed (D6) files — only
 * the private key is sealed. Null for password-protected rows (aes-256-gcm)
 * or a malformed key.
 */
export function didFromPublicKeyRow(workspace: AdfWorkspace): string | null {
  const row = workspace.getDatabase().getIdentityRaw('crypto:signing:public_key')
  if (!row || row.encryption_algo !== 'plain') return null
  try {
    return publicKeyToDid(extractRawPublicKey(row.value))
  } catch {
    return null
  }
}

/**
 * Whether the identity envelope is ours to act on: absent (plain keys) or
 * unlocked, else sealed with a key slot for our owner/runtime DID (a fresh
 * open has no cached DEK, so getEnvelopeState reports our own file as
 * 'foreign'). False for another owner's envelope.
 */
export function isIdentityEnvelopeOurs(workspace: AdfWorkspace, keys: CloneOwnerKeys): boolean {
  const state = workspace.getEnvelopeState('identity')
  if (state === 'absent' || state === 'unlocked') return true
  const ours = new Set([keys.ownerDid, keys.runtimeDid].filter(Boolean))
  return (workspace.readEnvelopeSlots('identity') ?? []).some(
    (s) => s.type !== 'password' && ours.has((s as KeySlotRecord).recipient_did)
  )
}

/**
 * Read the source's lineage reference off the untouched byte copy. Mirrors
 * sys_create_adf: `workspace.getDid() || config.id`. A DID that is not a
 * well-formed did:key is ignored entirely (config.id parent, no cert).
 */
export function snapshotCloneSource(copy: AdfWorkspace): CloneSourceRef {
  const raw = copy.getDid()
  const did = raw && didToPublicKey(raw) ? raw : null
  const derived = did ? didFromPublicKeyRow(copy) : null
  return { did, id: did || copy.getAgentConfig().id, didVerified: did !== null && derived === did }
}

/**
 * Remove or clear every table the user deselected:
 *   - adf_ tables: DELETE rows but keep schema (valid ADF structure)
 *   - virtual tables: DROP (their shadow tables go with them)
 *   - anything else (local_, …): DROP
 * Shadow tables of virtual tables are skipped — managed by their parent.
 */
export function clearUnselectedTables(db: Database.Database, selectedTables: Iterable<string>): void {
  const selected = new Set(selectedTables)
  const virtualRows = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND sql LIKE 'CREATE VIRTUAL TABLE%'"
  ).all() as Array<{ name: string }>
  const shadowPrefixes = virtualRows.map((v) => `${v.name}_`)
  const virtualSet = new Set(virtualRows.map((v) => v.name))

  const allRows = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
  ).all() as Array<{ name: string }>

  for (const row of allRows) {
    if (shadowPrefixes.some((prefix) => row.name.startsWith(prefix))) continue
    if (selected.has(row.name)) continue

    if (virtualSet.has(row.name)) {
      db.prepare(`DROP TABLE "${row.name}"`).run()
    } else if (row.name.startsWith('adf_')) {
      db.prepare(`DELETE FROM "${row.name}"`).run()
    } else {
      db.prepare(`DROP TABLE "${row.name}"`).run()
    }
  }
}

/**
 * Apply identity, provenance and lineage fixups to a cleared clone. Runs
 * AFTER clearUnselectedTables and the rename; every branch ends with the
 * clone parented to the source.
 */
export function applyCloneFixup(workspace: AdfWorkspace, opts: CloneFixupOptions): CloneFixupResult {
  const selected = new Set(opts.selectedTables)
  const { source, keys } = opts
  const warnings: string[] = []
  let cloneAttested = false
  let purgedAttestations = 0
  let identity: CloneFixupResult['identity']

  const stampLocalIdentity = () => {
    // Overwrite, not fill-in: the copy carries the SOURCE owner's stamps.
    workspace.setMeta('adf_owner_did', keys.ownerDid, 'readonly')
    if (keys.runtimeDid) workspace.setMeta('adf_runtime_did', keys.runtimeDid, 'readonly')
  }

  if (!selected.has('adf_identity')) {
    identity = 'fresh'
    // Envelopes + fresh keys + owner/operator certs for the NEW DID.
    opts.provisionFreshIdentity(workspace)
    const newDid = workspace.getDid()
    // No new DID (locked/foreign file) or the source's DID reappearing would
    // leave a clone that IS the source — abort so the caller discards it.
    if (!newDid || newDid === source.did) {
      throw new Error('Clone identity provisioning did not mint a new DID')
    }
    stampLocalIdentity()

    // The copy inherited the source's rotated-away DIDs, and minting just
    // appended the source's LIVE DID on top. A clone is a new lineage node:
    // its ancestry is adf_parent_did + the clone cert below, never history
    // (history would make resolveLineage treat it as the source itself).
    workspace.resetDidHistory()

    // Inherited certs are about the source DID — subject-mismatched forever.
    purgedAttestations = retainAttestationsForSubject(workspace, newDid)
    // Provenance, exactly as claimWorkspace records it. Skipped when the
    // source had no DID: there is nothing to scope the cert to, and the
    // config-id parent reference already carries the lineage.
    //
    // Signed ONLY for a verified source DID. adf_meta is unsigned: a crafted
    // file could carry a victim's DID there, and signing a `clone` cert
    // scoped to it would lend our owner key to a forged provenance claim.
    if (source.did) {
      if (!source.didVerified) {
        warnings.push('Source DID does not match its signing key — clone provenance was not signed.')
      } else if (!keys.ownerPrivateKey) {
        warnings.push('Owner key unavailable — clone provenance was not signed.')
      } else {
        appendAdfAttestation(workspace, createAttestation(
          { issuer: keys.ownerDid, subject: newDid, role: 'clone', issued_at: new Date().toISOString(), scope: source.did },
          keys.ownerPrivateKey
        ))
        cloneAttested = true
      }
    }
  } else {
    identity = 'kept'
    // Keys survive; the DID row may not (adf_meta deselected). Recompute it
    // from the public key row, which is plain for both unprotected and
    // envelope-sealed files. Password-protected keys can't be read without
    // the derived key — leave that case to the unlock path.
    if (!workspace.getDid()) {
      const did = didFromPublicKeyRow(workspace)
      if (did) workspace.setMeta('adf_did', did, 'readonly')
      else warnings.push('Keys are password-protected — adf_did was not recomputed; unlock the clone to restore it.')
    }
    if (!selected.has('adf_attestations')) {
      if (!isIdentityEnvelopeOurs(workspace, keys)) {
        // Another owner's sealed keys: stamping ourselves would claim a DID
        // we cannot sign for. Leave the source's stamps so the review gate
        // offers Claim, as it does when attestations were kept.
        warnings.push('Identity kept from another owner — use Claim to take ownership.')
      } else {
        // Same DID, so kept attestations would stay valid — but these were
        // deleted by the table clear. Reissue owner/operator for the LOCAL
        // owner and stamp the meta to match: cloning our own keys into our
        // tracked dir is a claim on the copy, whatever the stamps said.
        stampLocalIdentity()
        const issued = issueOwnerAttestation(workspace, keys)
        if (issued.length === 0) {
          warnings.push(
            keys.ownerPrivateKey
              ? 'No DID available — owner/operator certs were not issued.'
              : 'Owner key unavailable — owner/operator certs were not issued.'
          )
        }
      }
    } else {
      if (!workspace.getMeta('adf_owner_did')) workspace.setMeta('adf_owner_did', keys.ownerDid, 'readonly')
      if (keys.runtimeDid && !workspace.getMeta('adf_runtime_did')) {
        workspace.setMeta('adf_runtime_did', keys.runtimeDid, 'readonly')
      }
    }
  }

  // Child of the source in every branch. Overwrites the inherited value (the
  // SOURCE's parent) and re-inserts the row when adf_meta was cleared. setMeta
  // is an upsert whose ON CONFLICT touches only the value, so a kept row keeps
  // the readonly protection stamped at file creation and a re-inserted one
  // gets it from the argument.
  workspace.setMeta('adf_parent_did', source.id, 'readonly')

  return { did: workspace.getDid(), identity, cloneAttested, purgedAttestations, warnings }
}

export interface CloneAdfDeps {
  keys: CloneOwnerKeys
  provisionFreshIdentity: CloneFixupOptions['provisionFreshIdentity']
  /** The network limit of the source, from its ID and the text of its NETWORK_FILE. */
  network: (id: string, file: string | null) => NetworkRule | undefined
  /** Whether the file at `path`, a copy of the source with this config, is an agent the owner trusts: the clone then needs no review of its own. */
  isTrusted: (config: AgentConfig, path: string) => boolean
  /** Runs once the final .adf is in place (fleet refresh / directory tracking). */
  onCreated?: (filePath: string) => void
}

export interface CloneAdfResult {
  filePath: string
  name: string
  /** Final config (new id + name) — the caller marks it reviewed when `trusted` */
  config: AgentConfig
  /** What `isTrusted` said about the agent that was copied. */
  trusted: boolean
  fixup: CloneFixupResult
}

/**
 * Remove what SQLite and AdfDatabase.open leave beside a file (-wal, -shm, the
 * `.corrupt` original of a repair), plus the file itself, its journal and its
 * migration `.bak` unless `keepMain`. Missing files are fine; other errors
 * are swallowed unless `strict`.
 */
export function removeSqliteFiles(path: string, opts: { keepMain?: boolean; strict?: boolean } = {}): void {
  const targets = opts.keepMain
    ? [`${path}-wal`, `${path}-shm`, `${path}.corrupt`]
    : [path, `${path}-wal`, `${path}-shm`, `${path}-journal`, `${path}.corrupt`, `${path}.bak`]
  for (const p of targets) {
    try {
      if (existsSync(p)) unlinkSync(p)
    } catch (error) {
      if (opts.strict) throw error
    }
  }
}

/** The names buildClone works under: one left behind is a clone that was never finished. */
export const UNFINISHED_CLONE = /_clone(_\d+)?\.adf\.(cleared\.)?partial$/

/** Final paths of the clones being made, by canonicalPathKey: two at once take different names. */
const claimed = new Set<string>()

/**
 * The whole FILE_CLONE operation: copy → snapshot → clear → rename+id →
 * fixup → checkpoint → close → move into place.
 *
 * The parts that take as long as the file is large (the copy, its integrity
 * check, the clearing) run in a worker, so the other agents keep running, the
 * source included: the clone is the source as it was when the copy began.
 * This thread opens the copy between them for what needs keys or the
 * workspace.
 *
 * Work happens on `<name>.adf.partial` in the same directory: the tracked-dir
 * watcher and autostart filter on the `.adf` suffix, so a half-built clone is
 * never picked up as an agent, and the final rename is atomic on the same
 * volume. Any failure removes the partial (plus -wal/-shm) and rethrows.
 *
 * A clone that leaves anything out is written anew, so it holds live rows only.
 * What this thread replaces afterwards (keys, config) is zeroed with
 * `secure_delete`. In a clone with everything selected, rows the source had
 * already deleted may still be in the free pages, as in the source's.
 */
export async function cloneAdfFile(sourcePath: string, selectedTables: string[], deps: CloneAdfDeps): Promise<CloneAdfResult> {
  const dir = dirname(sourcePath)
  const originalName = basename(sourcePath, '.adf')
  let newName = `${originalName}_clone`
  let finalPath = join(dir, `${newName}.adf`)
  let counter = 2
  while (existsSync(finalPath) || claimed.has(AdfDatabase.canonicalPathKey(finalPath))) {
    newName = `${originalName}_clone_${counter}`
    finalPath = join(dir, `${newName}.adf`)
    counter++
  }
  const claim = AdfDatabase.canonicalPathKey(finalPath)
  claimed.add(claim)
  try {
    return await buildClone(sourcePath, newName, finalPath, selectedTables, deps)
  } finally {
    claimed.delete(claim)
  }
}

/**
 * What clearUnselectedTables does to the copy at `path`, as SQL for a worker,
 * and the adf_meta rows a cleared copy still needs.
 */
function recordClearing(path: string, selected: Set<string>): RecordedWrites {
  const copy = new Database(path, { readonly: true, fileMustExist: true })
  try {
    const { view, writes } = recordWrites(copy)
    // Dropping a vector table needs its module.
    view.loadExtension(vecExtensionPath())
    clearUnselectedTables(view, selected)
    if (!selected.has('adf_meta')) {
      // Without the first row every later open took the copy for an unversioned
      // file (it is at this build's latest schema: it was opened, so migrated,
      // before the clear): a backup and the whole migration on each open.
      // Without the second the next open checks the whole file again.
      const insert = view.prepare("INSERT INTO adf_meta (key, value, protection) VALUES (?, ?, 'readonly')")
      insert.run('adf_schema_version', String(ADF_LATEST_SCHEMA_VERSION))
      insert.run(CLEAN_CLOSE_META_KEY, new Date().toISOString())
    }
    return writes
  } finally {
    copy.close()
  }
}

async function buildClone(sourcePath: string, newName: string, finalPath: string, selectedTables: string[], deps: CloneAdfDeps): Promise<CloneAdfResult> {
  const tempPath = `${finalPath}.partial`
  /** What is left of tempPath after the clearing. */
  const clearedPath = `${finalPath}.cleared.partial`
  const discard = (): void => { for (const path of [tempPath, clearedPath]) removeSqliteFiles(path) }

  // A stale partial from a crashed run must not leak into this copy: fail
  // rather than copy over anything we could not remove.
  for (const path of [tempPath, clearedPath]) removeSqliteFiles(path, { strict: true })

  let fixup: CloneFixupResult
  let config: AgentConfig
  let trusted: boolean
  let workspace: AdfWorkspace | null = null
  try {
    try {
      await AdfDatabase.copyTo(sourcePath, tempPath, discard)
    } catch (error) {
      const code = (error as { code?: unknown }).code
      if (code !== 'SQLITE_NOTADB' && !String(code).startsWith('SQLITE_CORRUPT')) throw error
      // Too damaged for SQLite to copy: the open below says so, or repairs it.
      await fsp.copyFile(sourcePath, tempPath, constants.COPYFILE_EXCL)
    }
    workspace = AdfWorkspace.open(tempPath, { disposable: true })
    workspace.querySQL('PRAGMA secure_delete = ON')
    // The copy is still complete: read the SOURCE's lineage reference
    // (DID, else config.id) before any table is cleared.
    const source = snapshotCloneSource(workspace)
    // Asked of what was copied: the source may be another file by now.
    trusted = deps.isTrusted(workspace.getAgentConfig(), tempPath)
    const network = deps.network(workspace.getAgentConfig().id, workspace.readFile(NETWORK_FILE))
    const selectedSet = new Set(selectedTables)
    const clearing = recordClearing(tempPath, selectedSet)
    if (clearing.statements.length > 0) {
      workspace.close()
      workspace = null
      // Written anew: what was left out is not to be found in the clone's free pages.
      await writeCopy(tempPath, clearedPath, clearing, discard)
      removeSqliteFiles(tempPath, { strict: true })
      renameSync(clearedPath, tempPath)
      // Not AdfWorkspace.open: it would write the skill catalog into the
      // adf_files table just cleared.
      workspace = new AdfWorkspace(AdfDatabase.open(tempPath, { disposable: true }), tempPath)
      workspace.querySQL('PRAGMA secure_delete = ON')
    }
    if (workspace.getMeta('adf_schema_version') === null) {
      workspace.setMeta('adf_schema_version', String(ADF_LATEST_SCHEMA_VERSION), 'readonly')
    }

    // Rename + new config.id (same generator as AdfDatabase.create) in every
    // branch: the review gate keys on id alone, so a kept-identity clone
    // that inherited the source's id would inherit its reviewed status and
    // could autostart under the source's DID. Nothing else in the file keys
    // on the old id at this point.
    config = workspace.getAgentConfig()
    config.name = newName
    config.id = nanoid(12)
    workspace.setAgentConfig(config)
    // Settings know the source by its old id, so the clone carries the limit itself.
    writeNetworkFile(workspace.getDatabase(), network)

    fixup = applyCloneFixup(workspace, {
      selectedTables: selectedSet,
      source,
      keys: deps.keys,
      provisionFreshIdentity: deps.provisionFreshIdentity
    })

    // Fold the WAL back so the rename moves a single self-contained file.
    workspace.getDatabase().checkpoint()
    workspace.close()
    workspace = null
    removeSqliteFiles(tempPath, { keepMain: true })

    // Re-check: something may have claimed the name while we worked.
    if (existsSync(finalPath)) throw new Error(`A file named "${basename(finalPath)}" already exists.`)
    renameSync(tempPath, finalPath)
  } catch (error) {
    try { workspace?.close() } catch { /* already closed */ }
    discard()
    throw error
  }

  // The clone is complete once renamed; a failing notifier is a warning, not a failed clone.
  try {
    deps.onCreated?.(finalPath)
  } catch (error) {
    fixup.warnings.push(`Clone created, but the fleet was not notified: ${String(error)}`)
  }
  return { filePath: finalPath, name: newName, config, trusted, fixup }
}
