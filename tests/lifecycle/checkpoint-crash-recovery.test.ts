import { AgentNetworks } from '../../src/main/services/agent-network'
import { type ChildProcess, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { describe, expect, it } from 'vitest'

import { AdfWorkspace } from '../../src/main/adf/adf-workspace'
import { AgentRuntimeBuilder } from '../../src/main/runtime/agent-runtime-builder'
import { MockLLMProvider } from '../../src/main/runtime/headless'

const CHECKPOINT_KEY = 'adf_runtime_turn_checkpoint'
const CHILD_READY_PREFIX = 'CHECKPOINT_READY '
const CHILD_TIMEOUT_MS = 15_000

function waitForCheckpoint(child: ChildProcess, stderr: () => string): Promise<void> {
  return new Promise((resolve, reject) => {
    let stdout = ''
    const timeout = setTimeout(() => {
      cleanup()
      reject(new Error(`Timed out waiting for crash fixture checkpoint. stderr:\n${stderr()}`))
    }, CHILD_TIMEOUT_MS)

    const onData = (chunk: Buffer) => {
      stdout += chunk.toString()
      if (!stdout.split('\n').some(line => line.startsWith(CHILD_READY_PREFIX))) return
      cleanup()
      resolve()
    }
    const onError = (error: Error) => {
      cleanup()
      reject(error)
    }
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup()
      reject(new Error(
        `Crash fixture exited before checkpoint readiness (code=${code}, signal=${signal}). stderr:\n${stderr()}`,
      ))
    }
    const cleanup = () => {
      clearTimeout(timeout)
      child.stdout?.off('data', onData)
      child.off('error', onError)
      child.off('exit', onExit)
    }

    child.stdout?.on('data', onData)
    child.once('error', onError)
    child.once('exit', onExit)
  })
}

function waitForExit(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode })
  }
  return new Promise(resolve => {
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
}

describe('assembled-agent crash checkpoint recovery', () => {
  it('recovers a checkpoint left by a killed child process without replaying the turn', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'adf-lifecycle-crash-recovery-'))
    const filePath = join(tempDir, 'crashed-agent.adf')
    const fixturePath = fileURLToPath(new URL('./fixtures/checkpoint-crash-child.ts', import.meta.url))
    // The bundle lives in the worktree's gitignored out/ so its bare imports
    // resolve by walking up to node_modules. No link to node_modules is made:
    // a recursive delete would follow it into the shared tree.
    const bundleDir = fileURLToPath(new URL('../../out/test-fixtures/', import.meta.url))
    mkdirSync(bundleDir, { recursive: true })
    const childBundlePath = join(bundleDir, `checkpoint-crash-child-${process.pid}-${Date.now()}.mjs`)
    let stderr = ''
    let child: ChildProcess | null = null

    try {
      // Bundle repo TypeScript while keeping third-party packages external.
      await build({
        entryPoints: [fixturePath],
        outfile: childBundlePath,
        bundle: true,
        format: 'esm',
        platform: 'node',
        packages: 'external',
        target: 'node22',
      })

      child = spawn(process.execPath, [childBundlePath, filePath], {
        cwd: fileURLToPath(new URL('../..', import.meta.url)),
        env: { ...process.env, NODE_ENV: 'test' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })

      await waitForCheckpoint(child, () => stderr)
      const exited = waitForExit(child)
      expect(child.kill('SIGKILL')).toBe(true)
      await expect(exited).resolves.toMatchObject({ signal: 'SIGKILL' })
      child = null

      const workspace = AdfWorkspace.open(filePath)
      const provider = new MockLLMProvider()
      const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks() }).build({
        workspace,
        filePath,
        config: workspace.getAgentConfig(),
        provider,
        restoreLoop: true,
      })

      try {
        const checkpoint = JSON.parse(workspace.getMeta(CHECKPOINT_KEY) ?? 'null')
        expect(checkpoint).toMatchObject({
          status: 'interrupted',
          event_type: 'chat',
          scope: 'agent',
          replay: 'not_replayed',
          reason: 'stale_checkpoint_recovered_on_load',
        })

        expect(provider.getCallCount()).toBe(0)
        expect(workspace.getLogs(20).filter(log => log.event === 'turn_checkpoint_recovered')).toHaveLength(1)
        const notices = workspace.getLoop().flatMap(entry => (
          entry.role === 'user'
            ? entry.content_json.filter((block): block is { type: 'text'; text: string } =>
                block.type === 'text' && block.text.includes('was interrupted before clean completion'))
            : []
        ))
        expect(notices).toHaveLength(1)
        // The recovered agent must be told HOW LONG it was gone, not just that
        // it was interrupted — the checkpoint's started_at makes that knowable.
        expect(notices[0]?.text).toMatch(/That turn started at \d{4}-\d{2}-\d{2}T[\d:.]+Z/)
        expect(notices[0]?.text).toMatch(/so about .+ has passed since it began/)
      } finally {
        await agent.disposeAsync({ mode: 'immediate' })
      }
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
        await waitForExit(child)
      }
      rmSync(childBundlePath, { force: true })
      rmSync(tempDir, { recursive: true, force: true })
    }
  }, 30_000)
})
