import { describe, it, expect, afterAll } from 'vitest'
import { performance } from 'perf_hooks'
import { join } from 'path'
import { tmpdir } from 'os'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { AdfWorkspace } from '../../src/main/adf/adf-workspace'
import { ClientSessionRegistry, type ClientStreamSink } from '../../src/main/daemon/client-sessions'
import { InboxReadTool } from '../../src/main/tools/built-in/msg-read.tool'

/**
 * Inbox micro-benchmarks (opt-in: RUN_BENCH=1). Median of RUNS samples.
 * BENCH_OUT writes JSON.
 *
 * - inbox_full_read: every row of every status, original_message included,
 *   plus the structured clone IPC does. Studio did this on every inbound
 *   message (twice for the open agent: the push and the refetch).
 * - inbox_page_read: one status, newest page without original_message, and counts.
 * - inbox_preview / outbox_preview: Studio list pages including one lookahead row.
 * - outbox_full_read / outbox_count: previous and current reads for the Sent badge.
 * - daemon_publish_inbox: the daemon's `inbox` push to one focused session.
 * - msg_read_mark_200: msg_read of 200 unread messages, marking them read.
 */

const RUN = process.env.RUN_BENCH === '1'
const RUNS = 7
const INBOX_ROWS = 5000
const PAGE = 100
const results: Record<string, number> = {}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

function time(name: string, fn: () => unknown, setup?: () => void): void {
  setup?.()
  fn() // warm up
  const samples: number[] = []
  for (let i = 0; i < RUNS; i++) {
    setup?.()
    const start = performance.now()
    fn()
    samples.push(performance.now() - start)
  }
  results[name] = Number(median(samples).toFixed(3))
  console.log(`[bench] ${name}: ${results[name]} ms (median of ${RUNS})`)
}

function seed(ws: AdfWorkspace, rows: number, status?: 'unread'): void {
  const statuses = ['unread', 'read', 'archived'] as const
  const original = JSON.stringify({ update_id: 1, message: { text: 'x'.repeat(2000) } })
  for (let i = 0; i < rows; i++) {
    ws.addToInbox({
      from: `telegram:U${i % 25}`,
      content: `message body ${i} `.repeat(20),
      message_id: `chat:${i}`,
      source: 'telegram',
      source_context: { chat_id: i % 25 },
      received_at: 1_700_000_000_000 + i,
      status: status ?? statuses[i % 3],
      meta: { seq: i },
      original_message: original,
    })
  }
}

class NullSink implements ClientStreamSink {
  chars = 0
  write(chunk: string): boolean { this.chars += chunk.length; return true }
  once(): void {}
  destroy(): void {}
}

describe.skipIf(!RUN)('inbox bench', () => {
  const dir = mkdtempSync(join(tmpdir(), 'adf-inbox-bench-'))
  let ws: AdfWorkspace

  afterAll(() => {
    try { ws?.close() } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true })
    if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, JSON.stringify(results, null, 2))
  })

  it('seeds', () => {
    ws = AdfWorkspace.create(join(dir, 'agent-1.adf'), { name: 'agent-1' })
    seed(ws, INBOX_ROWS)
    expect(ws.getInboxCounts().total).toBe(INBOX_ROWS)
  }, 120_000)

  it('Studio inbox reads', () => {
    time('inbox_full_read', () => structuredClone({
      version: 1,
      messages: [...ws.getInbox('unread'), ...ws.getInbox('read'), ...ws.getInbox('archived')],
    }))
    time('inbox_page_read', () => structuredClone({
      messages: ws.readInbox('unread', PAGE, false),
      counts: ws.getInboxCounts(),
    }))
  }, 120_000)

  it('compares full outbox reads with badge counts and previews', () => {
    const original_message = 'x'.repeat(2000)
    for (let i = 0; i < INBOX_ROWS; i++) {
      ws.addToOutbox({
        from: 'agent-1', to: 'agent-2', content: `message body ${i} `.repeat(20),
        status: 'sent', created_at: 1_700_000_000_000 + i, original_message,
      })
    }
    const db = ws.getDatabase()
    expect(db.getOutboxCount()).toBe(INBOX_ROWS)
    time('outbox_full_read', () => structuredClone(ws.getOutbox()))
    time('outbox_count', () => db.getOutboxCount())
    const query = { preview: true, limit: PAGE + 1 }
    time('inbox_preview', () => structuredClone(db.readInboxPage(undefined, query, false)))
    time('outbox_preview', () => structuredClone(db.readOutboxPage(undefined, query)))
    time('outbox_preview_deep', () => structuredClone(db.readOutboxPage(undefined, { ...query, offset: 4800 })))
  }, 120_000)

  it('daemon inbox push to a focused session', () => {
    const sessions = new ClientSessionRegistry({ log: () => {} })
    const { sessionId } = sessions.create({ client: 'bench', version: '1' })
    sessions.setFocus(sessionId, 'agent-1-id')
    const sink = new NullSink()
    sessions.attach(sessionId, sink, {})
    const target = { agentId: 'agent-1-id', filePath: ws.getFilePath() }
    time('daemon_publish_inbox', () => sessions.publishInbox(ws, target))
    sessions.dispose()
  }, 120_000)

  it('msg_read marks 200 unread messages read', () => {
    const readWs = AdfWorkspace.create(join(dir, 'agent-2.adf'), { name: 'agent-2' })
    const tool = new InboxReadTool()
    time(
      'msg_read_mark_200',
      () => tool.execute({ limit: 200 }, readWs),
      () => {
        readWs.deleteInboxByFilter({ status: 'read' })
        if (readWs.getUnreadCount() < 200) seed(readWs, 200 * (RUNS + 2), 'unread')
      },
    )
    readWs.close()
  }, 120_000)
})
