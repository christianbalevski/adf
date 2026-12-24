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
      loadComputePolicy({ networks: { [id]: mode === 'offline' ? { mode } : { mode, domains: ['example.com', 'registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org'] } } })
      const name = isolatedContainerName('Probe', id)
      console.log(mode, name)
      const run = (cmd: string) => service.execInContainer(name, '/workspace', cmd, 240000)
      let ready = false
      try {
        await service.ensureIsolatedRunning('Probe', id, [], undefined, false)
        ready = true
        // QEMU retains a control TAP without a default route.
        assert.doesNotMatch((await run('cat /proc/net/route')).stdout, /^\S+\s+00000000\s/m)
        assert.notEqual((await run('curl -fsS --max-time 5 http://1.1.1.1')).code, 0)
        const get = (domain: string) => run('curl --max-time 25 -fsS https://' + domain + '/')
        const check = async (command: string, expected: RegExp) => {
          const result = await run(command)
          assert.equal(result.code, 0, result.stderr.slice(-1000))
          assert.match(result.stdout, expected, result.stderr.slice(-1000))
          console.log(command.split(' ')[0], 'passed')
        }
        assert.notEqual((await get('example.org')).code, 0)
        if (mode === 'offline') assert.notEqual((await get('example.com')).code, 0)
        if (mode === 'allowlist') {
          await check('curl -fsS https://example.com', /Example Domain/)
          assert.notEqual((await run('curl -fsS --resolve example.org:443:127.0.0.2 https://example.org/')).code, 0)
          await check('npm install --ignore-scripts --no-audit --no-fund --fetch-retries=0 is-number@7.0.0 && test -s node_modules/is-number/index.js && echo installed', /installed/)
          await check('python3 -m pip install --disable-pip-version-check --no-cache-dir --retries 1 --target=/tmp/python idna==3.10', /Successfully installed/)
          await check('chromium --no-sandbox --headless --disable-gpu --disable-dev-shm-usage --user-data-dir=/tmp/network-browser --dump-dom https://example.com', /<title>Example Domain<\/title>/)
          assert.ok(await service.stopContainer(name))
          await service.ensureIsolatedRunning('Probe', id, [], undefined, false)
          await check('curl -fsS https://example.com', /Example Domain/)
          assert.equal(await service['isIdle'](name), true, 'The gateway alone must allow idle eviction')
          assert.notEqual((await get('example.org')).code, 0)
        }
        console.log(mode, 'passed')
      } finally {
        // Preserve the original provisioning error when no container was created.
        if (ready) await service.destroyContainer(name)
        else await service.destroyContainer(name).catch(() => {})
      }
    }
  } finally { service.beginShutdown() }
}

mkdtemp(join(tmpdir(), 'adf-network-')).then(async dir => {
  try { await probe(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}).catch(error => { console.error(error); process.exitCode = 1 })
