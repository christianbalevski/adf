import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from 'vitest'
import { leaseKeyForCanonicalPath } from '../../../src/main/runtime/agent-lease'
import { IPC } from '../../../src/shared/constants/ipc-channels'
import { writeV2Adf, writeV31Adf } from '../../helpers/old-schema-adf'
import { rows, storedKeys } from '../harness/checks'
import type { TestEnv } from '../harness/env'
import { FIXTURE_IDS, IDENTITY } from '../harness/fixtures'
import type { Scenario } from '../harness/scenario'

/** The old files' ids: reviewed, so only their schema version keeps the sweep out. */
const OLD_IDS = { 'agent-4': '5f1d7a3e-2c4b-4e8a-9b6d-0a1b2c3d4e04', 'agent-5': '5f1d7a3e-2c4b-4e8a-9b6d-0a1b2c3d4e05' } as const

/** Each run's old files and their bytes before the backend booted, by run root. */
const oldFiles = new Map<string, Array<{ filePath: string; sha256: string }>>()

const sha256 = (filePath: string) => createHash('sha256').update(readFileSync(filePath)).digest('hex')

/**
 * The boot envelope sweep (spec §8): the daemon provisions the reviewed
 * agents of the tracked folders that have no keys, 2 s after boot. Here it runs at boot and has finished
 * before the scenario starts (Scenario.envelopeSweep).
 *
 * - agent-1: reviewed, no keys → provisioned (keys, DID, owner and operator
 *   attestations).
 * - agent-2: not reviewed → untouched.
 * - agent-3: reviewed, but another live runtime holds its lease → untouched
 *   (provisioned when next opened where it runs).
 * - agent-4 (schema v31) and agent-5 (v2, older than the migration ladder),
 *   both reviewed: the sweep never migrates, so both are left
 *   byte-identical (checked in `run`; no .bak, no sidecars in the listing).
 *   Opening agent-5 is refused.
 */
export const bootEnvelopeSweepScenario: Scenario = {
  name: 'boot-envelope-sweep',
  description: 'Boot with the agents folder tracked: the envelope sweep provisions the reviewed agent, leaves the unreviewed one, the one another runtime runs, and the two that need a schema upgrade.',
  fixtures: [{ name: 'agent-1' }, { name: 'agent-2', reviewed: false }, { name: 'agent-3' }],
  envelopeSweep: 'boot',
  settings: (env) => {
    holdLeaseElsewhere(env, join(env.agentsDir, 'agent-3.adf'))
    const v31 = join(env.agentsDir, 'agent-4.adf')
    const v2 = join(env.agentsDir, 'agent-5.adf')
    writeV31Adf(v31, { id: OLD_IDS['agent-4'], name: 'agent-4', createdDate: '2026-10-14' })
    writeV2Adf(v2, { id: OLD_IDS['agent-5'], name: 'agent-5' })
    oldFiles.set(env.root, [v31, v2].map((filePath) => ({ filePath, sha256: sha256(filePath) })))
    return {
      trackedDirectories: [env.agentsDir],
      reviewedAgents: Object.fromEntries([FIXTURE_IDS['agent-1'], FIXTURE_IDS['agent-3'], ...Object.values(OLD_IDS)].map((id) => [id, 'accepted'])),
    }
  },
  quietMs: 500,
  held: ['agent-3'],
  // The sweep ran at boot; `check` reads what it left.
  async run(ctx) {
    for (const { filePath, sha256: before } of oldFiles.get(ctx.env.root) ?? []) {
      expect(sha256(filePath), `${filePath} after the sweep`).toBe(before)
    }
    oldFiles.delete(ctx.env.root)
    // What the user sees opening a file too old to upgrade.
    expect(await ctx.refused(IPC.FILE_OPEN, { filePath: join(ctx.env.agentsDir, 'agent-5.adf') }))
      .toMatchObject({ error: expect.stringMatching(/^agent-5\.adf uses schema v2, which this version cannot upgrade .* The file was not changed\./) })
  },
  check(run) {
    expect(storedKeys(run, 'agent-1')).toEqual({
      'crypto:envelope:credentials': 'plain', 'crypto:envelope:identity': 'plain',
      'crypto:signing:private_key': 'env:identity', 'crypto:signing:public_key': 'plain',
    })
    expect(rows(run, 'agent-1', 'adf_attestations')).toMatchObject([{ role: 'owner', issuer: IDENTITY.ownerDid }, { role: 'operator', issuer: IDENTITY.runtimeDid }])
    expect(rows(run, 'agent-1', 'adf_meta')).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'adf_owner_did', value: IDENTITY.ownerDid }), expect.objectContaining({ key: 'adf_runtime_did', value: IDENTITY.runtimeDid }),
    ]))
    for (const file of ['agent-2', 'agent-3']) {
      expect(storedKeys(run, file)).toEqual({})
      expect(rows(run, file, 'adf_attestations')).toEqual([])
    }
    // No backup, no sidecar.
    expect(run.state.tree.filter((l) => l.startsWith('f agents/'))).toEqual(['agent-1', 'agent-2', 'agent-3', 'agent-4', 'agent-5'].map((n) => `f agents/${n}.adf`))
  },
}

/**
 * A lease on `filePath` held by another runtime: this test process's pid (so
 * alive) and a runtime id no backend has, with no endpoint to probe.
 */
function holdLeaseElsewhere(env: TestEnv, filePath: string): void {
  const canonical = realpathSync.native(filePath)
  mkdirSync(env.leaseDir, { recursive: true })
  writeFileSync(join(env.leaseDir, `${leaseKeyForCanonicalPath(canonical)}.json`), JSON.stringify({
    v: 1,
    path: canonical,
    agentId: null,
    holder: {
      kind: 'studio-embedded',
      pid: process.pid,
      runtimeId: 'ffffffffffffffff',
      hostname: 'other-runtime',
      settingsPath: join(env.root, 'other-runtime', 'adf-settings.json'),
      startedAt: env.startedAt,
      version: null,
      endpoint: null,
    },
    acquiredAt: env.startedAt,
  }, null, 2))
}
