// Opt-in, real Podman test. Never start/stop the shared MCP container or use owner settings.
// Run with npx tsx scripts/firecracker/targets.ts. Add --vm after building the supervisor.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

async function smoke(dir: string) {
  process.env.ADF_USER_DATA_DIR = dir
  process.env.ADF_LEASE_DIR = dir
  process.env.ADF_COMPUTE_WARM = '0'
  delete process.env.ADF_FIRECRACKER_AGENTS
  const { RuntimeService } = await import('../../src/main/runtime/runtime-service')
  const { MockLLMProvider } = await import('../../src/main/runtime/headless')
  const { FileSettingsStore } = await import('../../src/main/daemon/file-settings-store')
  const { createDaemonHttpApi } = await import('../../src/main/daemon/http-api')
  const { runCli } = await import('../../src/main/cli')
  const { PodmanService, isolatedContainerName } = await import('../../src/main/services/podman.service')
  const { loadComputePolicy } = await import('../../src/main/services/compute-policy')
  const { AgentNetworks } = await import('../../src/main/services/agent-network')
  const { ComputeExecTool } = await import('../../src/main/tools/built-in/compute-exec.tool')
  const { buildComputeCapabilities } = await import('../../src/main/tools/built-in/compute-capabilities')
  const settings = new FileSettingsStore(join(dir, 'settings.json'))
  const networks = new AgentNetworks(() => settings.get('compute'))
  const service = new PodmanService({ networks })
  const runtime = new RuntimeService({ networks, enforceReviewGate: false })
  /** What a restart does: read the saved policy and network limits again. */
  const reload = () => {
    const compute = new FileSettingsStore(settings.filePath).get('compute')
    loadComputePolicy(compute)
    Object.assign(runtime, { networks: new AgentNetworks(() => compute) })
  }
  const token = randomUUID()
  const server = createDaemonHttpApi(runtime, {
    computeService: service, settingsStore: settings, security: { token }, web: { enabled: false },
  })
  const podman = (...args: string[]) => execFileSync('podman', args, {
    windowsHide: true, encoding: 'utf8', timeout: 180000,
  }).trim()
  const name = 'target-' + randomUUID()
  const marker = randomUUID()
  let container: string | undefined
  let vm: string | undefined
  try {
    const url = await server.listen({ host: '127.0.0.1', port: 0 })
    async function cli(...args: string[]) {
      let out = ''
      let err = ''
      const status = await runCli(['--url', url, '--token', token, '--json', 'compute', ...args], {
        fetch, stdout: s => { out += s }, stderr: s => { err += s },
      })
      assert.equal(status, 0, args.join(' ') + ': ' + err)
      return JSON.parse(out)
    }
    const { id } = runtime.createAgent({ name: 'smoke', provider: new MockLLMProvider() })
    const { workspace } = runtime.getAgentWorkspace(id)!
    const tool = new ComputeExecTool(service, () => buildComputeCapabilities(runtime.getAgentConfig(id).config, {
      podmanService: service, computeSettings: settings.get('compute'), runtimeHostAllowed: false,
      network: runtime.networks.get(id),
    }))
    async function command(expected: string, input: string) {
      const result = await tool.execute({ command: input }, workspace)
      assert.ok(!result.isError, result.content)
      const parsed = JSON.parse(result.content)
      assert.equal(parsed.target, expected)
      assert.equal(parsed.exit_code, 0, parsed.stderr)
      return parsed.stdout
    }

    container = podman('run', '-d', '--name', name, '--network=none', 'docker.io/library/debian:bookworm-slim', 'sleep', '1800')
    const target = await cli('add', 'Sandbox', 'podman', name, '/tmp')
    assert.equal(target.expectedContainerId, container)
    assert.equal((await cli('test', target.alias)).running, true)
    assert.ok((await tool.execute({ command: 'true', target: target.alias }, workspace)).isError)
    await cli('agent', id, 'targets=' + target.alias, 'default=' + target.alias, 'access=locked')
    assert.equal((await cli('show', target.alias, 'summary')).assigned[0].id, id)
    assert.equal(await command(target.alias, 'printf ' + marker + ' > proof && pwd'), '/tmp')
    assert.equal(podman('exec', container, 'cat', '/tmp/proof'), marker)
    const activity = await cli('show', target.alias, 'activity')
    assert.equal(activity.entries.at(-1).agentId, id)
    // Owner policy must override even a valid, live external assignment.
    assert.equal((await cli('network', id, 'offline', '--yes')).restartRequired, true)
    reload()
    assert.equal((await cli('network', id)).network, 'Offline')
    for (const blocked of [target.alias, 'shared', 'host']) {
      assert.ok((await tool.execute({ command: 'true', target: blocked }, workspace)).isError)
    }
    await cli('network', id, 'inherit', '--yes')
    reload()
    assert.equal(await command(target.alias, 'cat proof'), marker)
    await cli('forget', target.alias, '--yes')
    assert.ok((await tool.execute({ command: 'rm proof' }, workspace)).isError)
    assert.equal(podman('exec', container, 'cat', '/tmp/proof'), marker)
    console.log(process.platform, 'CLI, daemon, container pin, assignment, compute_exec, activity and revocation passed')

    if (process.argv.includes('--vm')) {
      const image = process.env.ADF_FIRECRACKER_IMAGE
      const monitor = process.env.ADF_FIRECRACKER_VMM ?? 'firecracker'
      assert.ok(image)
      delete process.env.ADF_FIRECRACKER_IMAGE
      delete process.env.ADF_FIRECRACKER_VMM
      await cli('settings', 'backend=vm', 'vmMonitor=' + monitor, 'vmImage=' + image)
      // Re-read the persisted policy as at daemon startup, without environment overrides.
      reload()
      await cli('agent', id, 'targets=isolated', 'default=isolated', 'desktop=off')
      vm = isolatedContainerName('smoke', id)
      assert.ok(vm.startsWith('adf-fc-'))
      assert.equal(await command('isolated', 'printf ' + marker + ' > proof && pwd'), '/workspace')
      const summary = await cli('show', vm, 'summary')
      assert.equal(summary.running, true)
      assert.equal(summary.assigned[0].id, id)
      await cli('stop', vm, '--yes')
      assert.equal(await command('isolated', 'cat proof'), marker)
      console.log(process.platform, monitor, 'saved policy, private workspace, stop and persistent restart passed')
    }
  } catch (error) {
    console.error('Real target check failed', error)
    // Production supervisors disable persistent logs. On a failed first boot
    // of this disposable guest, attach once to show the jailer's startup error.
    if (vm && process.env.CI && !process.env.ADF_SMOKE_LIVE_OAUTH) {
      try {
        if (podman('inspect', '--format', '{{.State.Status}}', vm) === 'exited') {
          execFileSync('podman', ['start', '--attach', vm], { windowsHide: true, stdio: 'inherit', timeout: 15000 })
        }
      } catch { /* preserve the original failure */ }
    }
    throw error
  } finally {
    await server.close()
    await runtime.shutdownAll()
    service.beginShutdown()
    await service.pendingStarts()
    if (container) podman('rm', '-f', container)
    if (vm && (await service.listContainers()).some(row => row.name === vm)) assert.ok(await service.destroyContainer(vm))
  }
}

void mkdtemp(join(tmpdir(), 'adf-targets-')).then(async dir => {
  try { await smoke(dir) } finally { await rm(dir, { recursive: true, force: true }) }
})
