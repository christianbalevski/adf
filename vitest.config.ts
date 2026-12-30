import { defineConfig, configDefaults } from 'vitest/config'
import { HeaviestFirstSequencer } from './vitest.sequencer'

// .claude/ can hold session worktrees (full repo copies) — scanning them
// double-runs every suite and races port-binding integration tests.
// skills/*/tests are node:test suites for the skill packages; they run in
// the agent sandbox with its own dependencies (jszip, pdf-lib), not here.
// STUDIO_DAEMON_EXCLUDE=1 leaves out tests/studio-daemon: CI's full-suite jobs
// have no daemon bundle, and the studio-daemon job runs that suite under
// Electron-as-Node with the bundle required.
const exclude = [
  ...configDefaults.exclude, '.claude/**', 'skills/*/tests/**',
  ...(process.env.STUDIO_DAEMON_EXCLUDE === '1' ? ['tests/studio-daemon/**'] : []),
]

// These assert latency budgets of 50-100 ms, which other test files on the same
// machine use up. They run last, one file at a time.
const timing = [
  'tests/daemon-client-routes.test.ts',
  'tests/daemon-file-batch.test.ts',
  'tests/daemon-scan-blocking.test.ts',
  'tests/unit/utils/stall-monitor.test.ts',
]

export default defineConfig({
  test: {
    exclude,
    sequence: { sequencer: HeaviestFirstSequencer },
    projects: [
      // The TUI suites (ink renders, mock daemons) run in worker threads: the
      // forks pool's child processes die at teardown on Windows ("Worker
      // exited unexpectedly"). They never load native modules.
      // Each test drives a real ink render against a mock daemon; on a loaded
      // CI runner (macOS: 400 files in parallel) a whole chat turn can pass 5s.
      { extends: true, test: { name: 'tui', include: ['tests/tui/**/*.test.{ts,tsx}'], setupFiles: ['tests/isolate-user-data.setup.ts', 'tests/tui/theme-env.setup.ts', 'tests/tui/no-browser.setup.ts', 'tests/tui/no-console-window.setup.ts'], pool: 'threads', testTimeout: 15_000 } },
      // 15s, not 5s: many tests open databases or start processes, and share the
      // machine with every other worker. A limit a test sets itself still applies.
      { extends: true, test: { name: 'unit', exclude: [...exclude, 'tests/tui/**', ...timing], setupFiles: ['tests/isolate-user-data.setup.ts'], testTimeout: 15_000, hookTimeout: 30_000 } },
      { extends: true, test: { name: 'timing', include: timing, setupFiles: ['tests/isolate-user-data.setup.ts'], testTimeout: 15_000, hookTimeout: 30_000, maxWorkers: 1, sequence: { groupOrder: 1 } } },
    ],
  },
})
