import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ParityBackend } from './backend'
import { DAEMON_BUNDLE, daemonBackend } from './daemon-backend'
import { diffRendered, renderRecording } from './format'
import { toGoldenForm } from './normalize'
import { runScenario, type ParityScenario, type RunOptions } from './scenario'

/**
 * The checks every domain scenario gets (README "Adding a scenario"):
 *
 * - local: Studio on the built daemon in a child process, stable across
 *   PARITY_RUNS and equal to its committed recording
 *   (`recordings/<name>.local.txt`);
 * - remote: Studio in `mode: 'remote'` with the real remote connector, on the
 *   same daemon behind a loopback proxy that acts as another machine
 *   (daemon-backend.ts `remote: true`), compared with a local run. What
 *   differs is committed as a line diff (`recordings/<name>.remote.diff`), so
 *   a new difference between the two shows in review.
 *
 * Skipped without out/main/daemon.js (daemon.test.ts reports a missing or
 * stale bundle).
 */

const RUNS = Math.max(1, Number(process.env.PARITY_RUNS ?? 1))
const BUNDLE = existsSync(DAEMON_BUNDLE)
const RECORDINGS = resolve(__dirname, '../recordings')

export interface ParityCaseOptions {
  /**
   * Wraps the backend of a run, for a domain whose scenarios need the
   * machine set up before the backend boots (e.g. a loopback server whose
   * port the daemon child's fence must allow: it reads its ports at spawn).
   */
  backend?: (backend: ParityBackend) => ParityBackend
}

/** One run in golden form (platform differences folded, harness/normalize.ts). */
async function goldenText(scenario: ParityScenario, backend: ParityBackend, opts: RunOptions = {}): Promise<string> {
  const { normalized } = await runScenario(scenario, backend, opts)
  return renderRecording(toGoldenForm(normalized))
}

export function parityCases(domain: string, scenarios: readonly ParityScenario[], opts: ParityCaseOptions = {}): void {
  const wrap = opts.backend ?? ((b: ParityBackend) => b)
  const runLocal = (scenario: ParityScenario): Promise<string> => goldenText(scenario, wrap(daemonBackend()))
  /** The first local run of each scenario, shared with its remote comparison. */
  const firstLocal = new Map<string, string>()

  describe.skipIf(!BUNDLE)(`parity: ${domain}, local daemon (child process)`, () => {
    for (const scenario of scenarios) {
      it(`${scenario.name}: stable and matches its recording`, async () => {
        const first = await runLocal(scenario)
        firstLocal.set(scenario.name, first)
        for (let run = 1; run < RUNS; run++) {
          expect(diffRendered(first, await runLocal(scenario), { expected: 'run 1', actual: `run ${run + 1}` })).toBe('')
        }
        await expect(first).toMatchFileSnapshot(resolve(RECORDINGS, `${scenario.name}.local.txt`))
      }, 60_000 + RUNS * 120_000)
    }
  })

  describe.skipIf(!BUNDLE)(`parity: ${domain}, remote daemon (behind a remote-acting proxy)`, () => {
    for (const scenario of scenarios) {
      it(`${scenario.name}: differs from local only as recorded`, async () => {
        const local = firstLocal.get(scenario.name) ?? await runLocal(scenario)
        for (let run = 0; run < RUNS; run++) {
          // Tolerant: a call remote mode refuses is part of the difference, not a crash.
          const remote = await goldenText(scenario, wrap(daemonBackend({ remote: true })), { tolerant: true })
          await expect(`${diffRendered(local, remote, { expected: 'local', actual: 'remote' })}\n`)
            .toMatchFileSnapshot(resolve(RECORDINGS, `${scenario.name}.remote.diff`))
        }
      }, 120_000 + RUNS * 120_000)
    }
  })
}
