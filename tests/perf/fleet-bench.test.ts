import { describe, it, expect, afterAll } from 'vitest'
import { performance } from 'perf_hooks'
import { join } from 'path'
import { tmpdir } from 'os'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { AdfWorkspace } from '../../src/main/adf/adf-workspace'
import { createDaemonVitalsDeps, type VitalsRuntime } from '../../src/main/daemon/vitals-routes'
import { RuntimeService } from '../../src/main/runtime/runtime-service'
import { AgentVitalsService } from '../../src/main/services/agent-vitals'
import { EventBridge } from '../../src/main/backend/daemon-mode/event-bridge'
import { DaemonModeSession } from '../../src/main/backend/daemon-mode/session'
import { DaemonClient } from '../../src/shared/daemon-client'
import { IPC } from '../../src/shared/constants/ipc-channels'
import { createFakeClientSession, createFakeDaemon } from '../backend/daemon-mode-fakes'

/**
 * Fleet-area benchmarks (opt-in: RUN_BENCH=1). Public APIs only, so the same
 * file runs against origin/main and the fix branch:
 *
 * - fleet_map_poll: the daemon's GET /fleet/map body (AgentVitalsService.getFleetStatus
 *   over createDaemonVitalsDeps) on a tracked tree of ~900 folders and 40 agents.
 *   The first poll walks the tree; the next ones (within the listing cache's
 *   15 s) measure wall time and event-loop busy time (ELU active) per poll.
 * - oversized_gap / evicted_gap: HTTP requests and TRACKED_DIRS_CHANGED pushes one
 *   stream gap costs Studio (EventBridge.handleGap) with 20 running agents.
 *   Older code ignores the gap's agentId and `?include=status`, and does the full resync.
 *
 * Results go to BENCH_OUT as JSON when set.
 */

const RUN = process.env.RUN_BENCH === '1'
const results: Record<string, number> = {}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]

function record(name: string, value: number, unit: string): void {
  results[name] = Number(value.toFixed(3))
  console.log(`[bench] ${name}: ${value.toFixed(3)} ${unit}`)
}

describe.skipIf(!RUN)('fleet bench', () => {
  const root = mkdtempSync(join(tmpdir(), 'adf-fleet-bench-'))

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
    if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, JSON.stringify(results, null, 2))
  })

  it('fleet_map_poll', async () => {
    // 6 × 6 × 6 × 4 folders (~900) with 40 agents spread over them.
    let agents = 0
    for (let a = 0; a < 6; a++) for (let b = 0; b < 6; b++) for (let c = 0; c < 6; c++) for (let d = 0; d < 4; d++) {
      const dir = join(root, `a${a}`, `b${b}`, `c${c}`, `d${d}`)
      mkdirSync(dir, { recursive: true })
      if ((a * 144 + b * 24 + c * 4 + d) % 21 === 0 && agents < 40) {
        AdfWorkspace.create(join(dir, `agent-${agents}.adf`), { name: `agent-${agents}` }).close()
        agents++
      }
    }
    const settings = { get: (key: string) => (key === 'trackedDirectories' ? [root] : key === 'maxDirectoryScanDepth' ? 5 : undefined) }
    const runtime = {
      getAgent: () => undefined,
      listLiveAgents: () => [],
      scanAdfFilesAsync: (dirs: string[], depth?: number) => RuntimeService.prototype.scanAdfFilesAsync.call(null, dirs, depth),
    } as unknown as VitalsRuntime
    const vitals = new AgentVitalsService(createDaemonVitalsDeps({ runtime, settings }))
    const first = performance.now()
    expect((await vitals.getFleetStatus()).agents).toHaveLength(agents)
    record('fleet_map_first_poll_wall_ms', performance.now() - first, 'ms (first poll: full walk)')

    const walls: number[] = []
    const busy: number[] = []
    for (let i = 0; i < 9; i++) {
      const elu = performance.eventLoopUtilization()
      const start = performance.now()
      await vitals.getFleetStatus()
      walls.push(performance.now() - start)
      busy.push(performance.eventLoopUtilization(elu).active)
    }
    record('fleet_map_poll_wall_ms', median(walls), 'ms/poll (median of 9 warm polls)')
    record('fleet_map_poll_loop_busy_ms', median(busy), 'ms/poll event loop busy')
  }, 120_000)

  it('stream gaps', async () => {
    const BASE = 'http://127.0.0.1:47385'
    const daemon = createFakeDaemon(BASE)
    const ids = Array.from({ length: 20 }, (_, i) => `5f1d7a3e-2c4b-4e8a-9b6d-0a1b2c3d4e${String(i).padStart(2, '0')}`)
    const file = (i: number) => `C:/agents/agent-${i}.adf`
    const summary = (i: number) => ({ id: ids[i], filePath: file(i), name: `agent-${i}`, handle: `agent-${i}`, autostart: false })
    const status = (i: number) => ({ ...summary(i), runtimeState: 'idle', targetState: null, loopCount: 1, loopStates: {} })
    daemon.routes.set('GET /agents', ({ query }) => ids.map((_, i) => (query.include === 'status' ? status(i) : summary(i))))
    ids.forEach((id, i) => daemon.routes.set(`GET /agents/${id}/status`, () => status(i)))
    daemon.routes.set(`GET /agents/${ids[0]}/loops`, () => ({ agentId: ids[0], loops: [{ name: 'main' }] }))
    daemon.routes.set(`GET /agents/${ids[0]}/chat`, () => ({ agentId: ids[0], loop: 'main', chatHistory: { version: 1, uiLog: [], llmMessages: [], total: 0, earlierCount: 0 } }))
    daemon.routes.set(`GET /agents/${ids[0]}/config`, () => ({ agentId: ids[0], config: { id: ids[0] } }))
    daemon.routes.set('GET /tracked-dirs', () => ({ maxDepth: 5, directories: ['C:/agents', 'C:/work', 'C:/more'] }))
    daemon.routes.set('GET /approvals', () => ({ pending: [], history: [] }))

    const pushes: string[] = []
    const session = new DaemonModeSession(createFakeClientSession(), { log: () => {}, warn: () => {} })
    const client = new DaemonClient({ baseUrl: BASE, fetch: daemon.fetch })
    const bridge = new EventBridge({
      session,
      output: { send: (channel) => { pushes.push(channel) }, sendAll: (channel) => { pushes.push(channel) } },
      batcher: { push: () => {}, flush: () => {} },
      client: () => client,
      log: { log: () => {}, warn: () => {} },
    })
    await session.openFile(file(0), async () => ids[0])
    bridge.seed(ids.map((_, i) => status(i)))

    const measure = async (name: string, gap: Parameters<EventBridge['handleGap']>[0]) => {
      daemon.requests.length = 0
      pushes.length = 0
      await bridge.handleGap(gap)
      record(`${name}_requests`, daemon.requests.length, 'HTTP requests')
      record(`${name}_tracked_dir_rescans`, pushes.filter((c) => c === IPC.TRACKED_DIRS_CHANGED).length, 'TRACKED_DIRS_CHANGED')
    }
    await measure('oversized_gap', { reason: 'oversized', dropped: 1, agentId: ids[0] } as Parameters<EventBridge['handleGap']>[0])
    await measure('evicted_gap', { reason: 'evicted', dropped: 5 })
  })
})
