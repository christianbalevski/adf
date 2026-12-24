import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DAEMON_BUNDLE } from './harness/daemon-backend'
import { scenarioTests } from './harness/scenario-tests'
import { CORE_SCENARIOS } from './scenarios/core'

/**
 * The daemon bundle the studio-daemon suite runs, and the core scenarios on it
 * (harness/scenario-tests.ts, README).
 *
 * Needs out/main/daemon.js (`npx electron-vite build`). Without it the suite
 * is skipped, or fails with STUDIO_DAEMON_REQUIRE_BUNDLE=1. A bundle older than the
 * newest file under src/main fails: it would test stale code.
 */

const REQUIRE = process.env.STUDIO_DAEMON_REQUIRE_BUNDLE === '1'
const BUNDLE = existsSync(DAEMON_BUNDLE)

function newestSource(dir: string): { file: string; mtimeMs: number } {
  let best = { file: '', mtimeMs: 0 }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) {
      const sub = newestSource(p)
      if (sub.mtimeMs > best.mtimeMs) best = sub
    } else if (/\.(ts|cjs|mjs|js|json)$/.test(entry.name)) {
      const m = statSync(p).mtimeMs
      if (m > best.mtimeMs) best = { file: p, mtimeMs: m }
    }
  }
  return best
}

describe('studio-daemon: daemon backend availability', () => {
  it.runIf(REQUIRE)('the daemon bundle exists (STUDIO_DAEMON_REQUIRE_BUNDLE=1)', () => {
    expect(BUNDLE, `${DAEMON_BUNDLE} is missing; run npx electron-vite build`).toBe(true)
  })
  it.runIf(BUNDLE)('the daemon bundle is newer than every file under src/main', () => {
    const newest = newestSource(resolve(__dirname, '../../src/main'))
    const bundle = statSync(DAEMON_BUNDLE).mtimeMs
    expect(bundle >= newest.mtimeMs, `${DAEMON_BUNDLE} is older than ${newest.file}; rebuild it (npx electron-vite build)`).toBe(true)
  })
})

scenarioTests('core', CORE_SCENARIOS)
