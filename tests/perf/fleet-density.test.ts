import { AgentNetworks } from '../../src/main/services/agent-network'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createDaemonVitalsDeps } from '../../src/main/daemon/vitals-routes'
import { AgentRuntimeBuilder } from '../../src/main/runtime/agent-runtime-builder'
import { createHeadlessAgent, MockLLMProvider } from '../../src/main/runtime/headless'
import { RuntimeService } from '../../src/main/runtime/runtime-service'
import { AgentVitalsService } from '../../src/main/services/agent-vitals'

// ADF_BENCH_AGENTS=1000 npm test -- tests/perf/fleet-density.test.ts
// Each agent has a real temporary file and lease. The mock provider holds
// every request until all agents are in flight. No external models or MCP.
const size = Number(process.env.ADF_BENCH_AGENTS ?? 0)

it.runIf(size > 0)('measures a file-backed fleet across idle and concurrent turns', async () => {
  expect(Number.isSafeInteger(size)).toBe(true)
  const dir = mkdtempSync(join(tmpdir(), 'adf-density-'))
  const ids: string[] = []
  const settings = { get: (key: string) => {
    if (key === 'reviewedAgents') return ids
    if (key === 'trackedDirectories') return [dir]
  } }
  let release!: () => void
  let gate: Promise<void>
  let pending = 0
  const runtime = new RuntimeService({ networks: new AgentNetworks(),
    settings,
    agentRuntimeBuilder: new AgentRuntimeBuilder({ networks: new AgentNetworks() }),
    providerFactory: () => {
      const provider = new MockLLMProvider({ tokensPerResponse: 128, streamDeltas: true })
      const respond = provider.createMessage.bind(provider)
      provider.createMessage = async options => {
        pending++
        await gate
        pending--
        return respond(options)
      }
      return provider
    },
  })
  let start = performance.now()
  let cpu = process.cpuUsage()
  function measure(phase: string): void {
    const { user, system } = process.cpuUsage(cpu)
    const { rss, heapUsed } = process.memoryUsage()
    process.stdout.write(JSON.stringify({
      size, phase, elapsedMs: Math.round(performance.now() - start),
      cpuMs: Math.round((user + system) / 1000), rssMiB: Math.round(rss / 2 ** 20),
      heapMiB: Math.round(heapUsed / 2 ** 20), peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024),
    }) + '\n')
    start = performance.now()
    cpu = process.cpuUsage()
  }

  try {
    for (let i = 0; i < size; i++) {
      const name = 'fleet' + i
      const agent = createHeadlessAgent({ networks: new AgentNetworks(),
        name, filePath: join(dir, name + '.adf'), provider: new MockLLMProvider(),
        createOptions: { autostart: true, start_in_state: 'idle' },
      })
      try { ids.push(agent.workspace.getAgentConfig().id) } finally { agent.dispose() }
      if (i % 200 === 199) await new Promise<void>(resolve => setImmediate(resolve))
    }
    measure('seed')
    const report = await runtime.autostartFromDirectories([dir], { maxDepth: 0 })
    measure('registered')
    expect(report.failed).toEqual([])
    expect(report.started).toHaveLength(size)
    const vitals = new AgentVitalsService(createDaemonVitalsDeps({ runtime, settings }))
    for (let i = 0; i < 10; i++) expect((await vitals.getFleetStatus()).agents).toHaveLength(size)
    measure('10 fleet polls')
    for (const round of ['first', 'second']) {
      gate = new Promise<void>(resolve => { release = resolve })
      const turns = Promise.allSettled(ids.map(id => runtime.sendChat(id, round + ' ' + 'a '.repeat(256))))
      while (pending < size && performance.now() - start < 180_000) {
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      measure(round + ' in flight')
      const concurrent = pending
      release()
      const errors = (await turns).filter(turn => turn.status === 'rejected')
      measure(round + ' completed')
      expect(errors).toEqual([])
      expect(concurrent).toBe(size)
    }
  } finally {
    release?.()
    for (const agent of runtime.listAgents()) await runtime.unloadAgent(agent.id)
    measure('unloaded')
    rmSync(dir, { recursive: true, force: true })
  }
}, 900_000)
