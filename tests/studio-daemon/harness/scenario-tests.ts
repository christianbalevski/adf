import { existsSync } from 'node:fs'
import { describe, it } from 'vitest'
import type { Backend } from './backend'
import { expectCleanRun } from './checks'
import { daemonBackend } from './daemon-backend'
import { DAEMON_BUNDLE } from './daemon-child'
import { runScenario, type Scenario } from './scenario'

/**
 * Runs every scenario of a domain twice: on a local daemon, and on one behind
 * a loopback proxy that acts as another computer (daemon-backend.ts
 * `remote: true`). Each run gets the scenario's own assertions and
 * expectCleanRun (checks.ts).
 *
 * Skipped without out/main/daemon.js (daemon.test.ts reports a missing or
 * stale bundle).
 */

export interface ScenarioTestOptions {
  /**
   * Wraps the backend of a run, for a domain whose scenarios need the
   * machine set up before the backend boots (e.g. a loopback server whose
   * port the daemon child's fence must allow: it reads its ports at spawn).
   */
  backend?: (backend: Backend) => Backend
}

export function scenarioTests(domain: string, scenarios: readonly Scenario[], opts: ScenarioTestOptions = {}): void {
  const wrap = opts.backend ?? ((b: Backend) => b)
  for (const remote of [false, true]) {
    describe.skipIf(!existsSync(DAEMON_BUNDLE))(`${domain}, ${remote ? 'remote' : 'local'} daemon`, () => {
      for (const scenario of scenarios) {
        it(scenario.name, async () => {
          const { run, ctx } = await runScenario(scenario, wrap(daemonBackend({ remote })))
          expectCleanRun(scenario, run, ctx)
        }, 180_000)
      }
    })
  }
}
