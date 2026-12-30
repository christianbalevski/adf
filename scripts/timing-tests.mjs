/**
 * These tests assert short latency budgets or compare timings, which other test
 * files on the same machine disturb. They run last, one file at a time.
 */
export const timingTests = [
  'tests/daemon-client-routes.test.ts',
  'tests/daemon-file-batch.test.ts',
  'tests/daemon-scan-blocking.test.ts',
  'tests/perf/markdown-stream.test.ts',
  'tests/perf/runtime.test.ts',
  'tests/unit/adapters/email-parse.test.ts',
  'tests/unit/runtime/event-expression.test.ts',
  'tests/unit/runtime/stream-binding-live-config.reopen.test.ts',
  'tests/unit/tools/db-execute-process.stop.test.ts',
  'tests/unit/tools/db-query-process.test.ts',
  'tests/unit/utils/stall-monitor.test.ts',
]
