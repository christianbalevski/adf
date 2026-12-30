/**
 * These tests assert latency budgets of 50-100 ms, which other test files on
 * the same machine use up. They run last, one file at a time.
 */
export const timingTests = [
  'tests/daemon-client-routes.test.ts',
  'tests/daemon-file-batch.test.ts',
  'tests/daemon-scan-blocking.test.ts',
  'tests/unit/utils/stall-monitor.test.ts',
]
