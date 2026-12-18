import { describe, it, afterAll } from 'vitest'
import { performance } from 'perf_hooks'
import { join } from 'path'
import { tmpdir } from 'os'
import { unlinkSync, existsSync, writeFileSync } from 'fs'
import { AdfWorkspace } from '../../src/main/adf/adf-workspace'
import { useMeshStore } from '../../src/renderer/stores/mesh.store'
import type { FleetAgentStatus } from '../../src/shared/types/ipc.types'

/**
 * Studio-side micro-benchmarks for the renderer perf review (opt-in:
 * RUN_BENCH=1). Results go to BENCH_OUT as JSON when set. The upload op
 * times both encodings; mesh_upsert_keeps_identity is false on code that
 * copies the fleet for an unchanged snapshot.
 */

const RUN = process.env.RUN_BENCH === '1'
const testFile = join(tmpdir(), `adf-renderer-bench-${Date.now()}.adf`)
const results: Record<string, number | boolean> = {}

const AUDIT_ROWS = 20_000
const LOCAL_TABLES = 5
const LOCAL_ROWS = 50_000
const UPLOAD_BYTES = 20 * 1024 * 1024
const FLEET_AGENTS = 500

function time(name: string, iterations: number, fn: () => unknown): void {
  fn() // warm up
  const runs: number[] = []
  for (let i = 0; i < iterations; i++) {
    const start = performance.now()
    fn()
    runs.push(performance.now() - start)
  }
  runs.sort((a, b) => a - b)
  const median = runs[Math.floor(runs.length / 2)]
  results[name] = Number(median.toFixed(4))
  console.log(`[bench] ${name}: ${median.toFixed(3)} ms/op median (${iterations} iters)`)
}

describe.skipIf(!RUN)('renderer perf bench', () => {
  let ws: AdfWorkspace

  afterAll(() => {
    try { ws?.close() } catch { /* ignore */ }
    for (const suffix of ['', '-shm', '-wal']) {
      const p = testFile + suffix
      if (existsSync(p)) try { unlinkSync(p) } catch { /* ignore */ }
    }
    if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, JSON.stringify(results, null, 2))
  })

  it('seeds an agent with a long audit history and large local tables', () => {
    ws = AdfWorkspace.create(testFile, { name: 'renderer-bench' })
    // adf_audit has no public writer that takes arbitrary rows; the bench
    // fills it through the open handle, as the runtime's archiver would.
    const sql = (ws as unknown as { db: { db: import('better-sqlite3').Database } }).db.db
    const blob = Buffer.alloc(4096, 0x61)
    const audit = sql.prepare('INSERT INTO adf_audit (source, start_seq, end_seq, entry_count, size_bytes, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    sql.transaction(() => {
      for (let i = 0; i < AUDIT_ROWS; i++) audit.run('loop', i * 10, i * 10 + 9, 10, blob.length, blob, Date.now())
    })()
    for (let t = 0; t < LOCAL_TABLES; t++) {
      sql.exec(`CREATE TABLE local_bench_${t} (id INTEGER PRIMARY KEY, body TEXT)`)
      const insert = sql.prepare(`INSERT INTO local_bench_${t} (body) VALUES (?)`)
      sql.transaction(() => { for (let i = 0; i < LOCAL_ROWS; i++) insert.run(`row ${i} `.repeat(8)) })()
    }
  }, 120_000)

  // What each 'tables' signal (every db_execute) costs the runtime per open panel.
  it('lists tables with row counts', () => {
    time('list_tables_with_counts', 20, () => ws.listLocalTables())
  }, 120_000)

  it('upload payload: number[] vs Uint8Array through structured clone (the IPC encoding)', () => {
    const file = new Uint8Array(UPLOAD_BYTES).fill(0x61).buffer
    // origin/main: the renderer sends Array.from(bytes); main rebuilds a Buffer from it.
    time('upload_payload_number_array', 5, () => Buffer.from(new Uint8Array(structuredClone(Array.from(new Uint8Array(file))))))
    time('upload_payload_uint8array', 5, () => Buffer.from(structuredClone(new Uint8Array(file))))
  }, 120_000)

  it('mesh upsert of an unchanged live snapshot', () => {
    const agents: FleetAgentStatus[] = Array.from({ length: FLEET_AGENTS }, (_, i) => ({
      filePath: `/fleet/agent-${i}.adf`, handle: `agent-${i}`, state: 'idle', participating: true, online: true, did: `did:key:z${i}`, didHistory: [`did:key:y${i}`],
    }))
    useMeshStore.getState().setAgents(agents)
    const snapshot = () => agents.map(({ online: _online, ...rest }) => ({ ...rest, didHistory: [...(rest.didHistory ?? [])] }))
    const before = useMeshStore.getState().agents
    useMeshStore.getState().upsertAgents(snapshot())
    results.mesh_upsert_keeps_identity = useMeshStore.getState().agents === before
    time('mesh_upsert_unchanged', 50, () => useMeshStore.getState().upsertAgents(snapshot()))
  })
})
