import { AgentNetworks } from '../../src/main/services/agent-network'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { performance } from 'perf_hooks'
import { join } from 'path'
import { tmpdir } from 'os'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'

const h = vi.hoisted(() => ({ userDataDir: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => h.userDataDir, on: () => {}, getName: () => 't', getVersion: () => '0' },
  // A usable (fake) keychain, so the owner identity can be created.
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
  shell: { openExternal: async () => {} },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
  BrowserWindow: class {},
  dialog: {},
}))

import { AdfWorkspace } from '../../src/main/adf/adf-workspace'
import { AgentRuntimeBuilder } from '../../src/main/runtime/agent-runtime-builder'
import { MockLLMProvider } from '../../src/main/runtime/headless/mock-provider'
import { LegacyStudioSettings } from '../helpers/legacy-studio-settings'
import { getTokenCounterService } from '../../src/main/services/token-counter.service'

/**
 * Boot-path micro-benchmarks (opt-in: RUN_BENCH=1). Every op goes through a
 * public API that is unchanged by the fixes, so the same file runs against
 * the code before and after them. Results go to BENCH_OUT as JSON when set.
 *
 * Reference on a dev box, before → after:
 *   anthropic_count_100_short      2600 ms → 3 ms (a tokenizer was built per call)
 *   second_open_20mb                 36 ms → 10 ms (integrity_check on every in-process reopen)
 *   envelope_sweep_20_provisioned   590 ms → 150 ms (a full open of every provisioned file)
 */

const RUN = process.env.RUN_BENCH === '1'
const results: Record<string, number> = {}
let root = ''

/** Median ms per op; `ceiling` guards against an order-of-magnitude regression only. */
async function time(name: string, runs: number, fn: () => unknown, ceiling?: number): Promise<void> {
  await fn() // warm up
  const samples: number[] = []
  for (let i = 0; i < runs; i++) {
    const start = performance.now()
    await fn()
    samples.push(performance.now() - start)
  }
  const median = samples.sort((a, b) => a - b)[Math.floor(runs / 2)]
  results[name] = Number(median.toFixed(3))
  console.log(`[bench] ${name}: median ${median.toFixed(3)} ms (${runs} runs)${ceiling === undefined ? '' : ` [ceiling ${ceiling} ms]`}`)
  if (ceiling !== undefined) expect(median, `${name} regressed`).toBeLessThan(ceiling)
}

describe.skipIf(!RUN)('boot bench', () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'adf-boot-bench-'))
    h.userDataDir = join(root, 'userData')
    mkdirSync(h.userDataDir)
  })

  afterAll(() => {
    if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, JSON.stringify(results, null, 2))
    rmSync(root, { recursive: true, force: true })
  })

  it('counts 100 short texts with the Anthropic tokenizer', async () => {
    const counter = getTokenCounterService()
    const texts = Array.from({ length: 100 }, (_, i) => `tool_${i}: ${'Reads a file from the workspace and returns its text. '.repeat(4)}`)
    await time('anthropic_count_100_short', 5, () => { for (const text of texts) counter.countTokens(text, 'anthropic') }, 100)
  }, 120_000)

  it('opens a 20 MB file this process already holds open', async () => {
    const file = join(root, 'big.adf')
    const ws = AdfWorkspace.create(file, { name: 'agent-1' })
    for (let i = 0; i < 20; i++) ws.writeFileBuffer(`data/blob-${i}.bin`, Buffer.alloc(1024 * 1024, 0x61 + i))
    ws.close()
    const holder = AdfWorkspace.open(file)
    try {
      await time('second_open_20mb', 7, () => AdfWorkspace.open(file).close())
    } finally {
      holder.close()
    }
  }, 120_000)

  it('opens and builds an agent with a long conversation', async () => {
    const filePath = join(root, 'history.adf')
    const ws = AdfWorkspace.create(filePath, { name: 'history' })
    const rows = 10_000
    ws.getDatabase().transaction(() => {
      for (let i = 0; i < rows; i++) {
        const reply = i % 2 === 1
        ws.appendToLoop(reply ? 'assistant' : 'user', [{ type: 'text', text: `message ${i}` }],
          reply ? 'mock' : undefined, reply ? { input: i, output: 12 } : undefined)
      }
    })
    ws.close()
    const builder = new AgentRuntimeBuilder({ networks: new AgentNetworks() })
    await time('load_agent_10k_messages', 9, async () => {
      const workspace = AdfWorkspace.open(filePath)
      const agent = await builder.build({
        filePath, workspace, config: workspace.getAgentConfig(), provider: new MockLLMProvider(), restoreLoop: true,
      })
      try {
        expect(agent.session.getMessages()).toHaveLength(rows)
      } finally {
        await agent.disposeAsync({ mode: 'immediate' })
      }
    })
  }, 120_000)

  it('sweeps 20 already provisioned agents', async () => {
    const tracked = join(root, 'tracked')
    mkdirSync(tracked)
    const settings = new LegacyStudioSettings()
    settings.set('trackedDirectories', [tracked])
    const owner = settings.getOwnerIdentity()
    owner.ensureIdentity()
    const reviewed: Record<string, string> = {}
    for (let i = 0; i < 20; i++) {
      const ws = AdfWorkspace.create(join(tracked, `agent-${i}.adf`), { name: `agent-${i}` })
      reviewed[ws.getAgentConfig().id] = 'accepted'
      owner.ensureWorkspaceIdentity(ws)
      ws.close()
    }
    settings.set('reviewedAgents', reviewed)
    await time('envelope_sweep_20_provisioned', 5, async () => {
      const sweep = await owner.sweepEnvelopeMigration()
      expect(sweep.failures).toEqual([])
    })
  }, 300_000)
})
