// Opt-in integration check against disposable, isolated workspaces on the selected Podman engine.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

async function probe(dir: string) {
  process.env.ADF_USER_DATA_DIR = dir
  process.env.ADF_LEASE_DIR = dir
  process.env.ADF_COMPUTE_WARM = '0'
  const { loadComputePolicy } = await import('../../src/main/services/compute-policy')
  const { PodmanService, isolatedContainerName } = await import('../../src/main/services/podman.service')
  const service = new PodmanService()
  try {
    for (const mode of ['offline', 'allowlist']) {
      const id = randomUUID()
      if (process.argv.includes('--vm')) process.env.ADF_FIRECRACKER_AGENTS = id
      loadComputePolicy({ networks: { [id]: mode === 'offline' ? { mode } : { mode, domains: ['example.com'] } } })
      const name = isolatedContainerName('Probe', id)
      console.log(mode, name)
      const run = (cmd: string) => service.execInContainer(name, '/workspace', cmd)
      try {
        await service.ensureIsolatedRunning('Probe', id, [], undefined, false)
        // QEMU retains a control TAP without a default route.
        assert.doesNotMatch((await run('cat /proc/net/route')).stdout, /^\S+\s+00000000\s/m)
        assert.notEqual((await run('curl -fsS --max-time 5 http://1.1.1.1')).code, 0)
        assert.notEqual((await run('curl -fsS --max-time 5 https://example.com')).code, 0)
        const get = (domain: string) => run('curl --max-time 20 -fsS http://127.0.0.1:17861/https://' + domain + '/')
        assert.notEqual((await get('example.org')).code, 0)
        const result = await get('example.com')
        if (mode === 'offline') assert.notEqual(result.code, 0)
        else assert.match(result.stdout, /Example Domain/, result.stderr)
        if (mode === 'allowlist') {
          assert.ok(await service.stopContainer(name))
          await service.ensureIsolatedRunning('Probe', id, [], undefined, false)
          assert.match((await get('example.com')).stdout, /Example Domain/)
          assert.notEqual((await get('example.org')).code, 0)
        }
        console.log(mode, 'passed')
      } finally {
        await service.destroyContainer(name)
      }
    }
  } finally { service.beginShutdown() }
}

mkdtemp(join(tmpdir(), 'adf-network-')).then(async dir => {
  try { await probe(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}).catch(error => { console.error(error); process.exitCode = 1 })
