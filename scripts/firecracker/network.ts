// Opt-in integration check against disposable, isolated workspaces on the selected Podman engine.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from 'node:tls'
import { addressCheck, guardedLookup } from '../../src/main/utils/guarded-fetch'

// Pin the currently trusted origin key from outside the workspace. A certificate
// created and trusted only inside the guest cannot satisfy this check.
async function originPin(host: string): Promise<string> {
  const socket = connect({
    host, port: 443, servername: host, rejectUnauthorized: true,
    lookup: guardedLookup(addressCheck(new URL('https://' + host), { publicOnly: true })),
  })
  try {
    await once(socket, 'secureConnect', { signal: AbortSignal.timeout(25_000) })
    const certificate = socket.getPeerX509Certificate()
    assert.ok(certificate)
    const key = certificate.publicKey.export({ type: 'spki', format: 'der' })
    return 'sha256//' + createHash('sha256').update(key).digest('base64')
  } finally { socket.destroy() }
}

type Rule = { mode: 'offline' } | { mode: 'allowlist'; domains: string[] }

// One agent whose owner changes its limit. Each step finds the workspace that
// the last one left running, made for another limit, and must keep its files.
async function probe(dir: string) {
  process.env.ADF_USER_DATA_DIR = dir
  process.env.ADF_LEASE_DIR = dir
  process.env.ADF_COMPUTE_WARM = '0'
  const vm = process.argv.includes('--vm')
  const id = randomUUID()
  if (vm) process.env.ADF_FIRECRACKER_AGENTS = id
  const { AgentNetworks } = await import('../../src/main/services/agent-network')
  const { PodmanService, isolatedContainerName } = await import('../../src/main/services/podman.service')
  const name = isolatedContainerName('Probe', id)
  let service = new PodmanService({ networks: new AgentNetworks() })

  const run = (cmd: string) => service.execInContainer(name, '/workspace', cmd, 240000)
  const check = async (command: string, expected: RegExp) => {
    const result = await run(command)
    assert.equal(result.code, 0, result.stderr.slice(-1000))
    assert.match(result.stdout, expected, result.stderr.slice(-1000))
    console.log(command.split(' ')[0], 'passed')
  }
  const refused = async (domain: string) => assert.notEqual((await run('curl --max-time 25 -fsS https://' + domain + '/')).code, 0, domain)
  /** The guest names its gateway for any host, so the refusal has to happen at TLS. */
  const refusedAtTls = async (host: string) => {
    const denied = await run(`curl --max-time 10 -sS --resolve ${host}:443:127.0.0.2 https://${host}/`)
    assert.equal(denied.code, 35, `Expected TLS handshake rejection for ${host}: ${denied.stderr}`)
  }
  /** A restart of the runtime with this limit saved. */
  const restart = async (step: string, rule?: Rule) => {
    console.log(step, name)
    service.beginShutdown()
    const networks = new AgentNetworks(() => rule && { networks: { [id]: rule } })
    service = new PodmanService({ networks })
    await service.ensureIsolatedRunning('Probe', id, [], undefined, false)
    if (!rule) return networks
    // QEMU retains a control TAP without a default route.
    assert.doesNotMatch((await run('cat /proc/net/route')).stdout, /^\S+\s+00000000\s/m)
    assert.notEqual((await run('curl -fsS --max-time 5 http://1.1.1.1')).code, 0)
    await refused('example.org')
    return networks
  }

  let failed = true
  try {
    await restart('no limit')
    await check('echo kept > proof && cat proof', /kept/)
    if (!vm) assert.match((await run('cat /proc/net/route')).stdout, /^\S+\s+00000000\s/m)

    const networks = await restart('allowed sites', { mode: 'allowlist', domains: ['example.com', '*.npmjs.org', 'pypi.org', 'files.pythonhosted.org'] })
    await check('cat proof', /kept/)
    await check('curl -fsS https://example.com', /Example Domain/)
    const pin = await originPin('pypi.org')
    const pinned = (key: string) => `curl --max-time 25 -fsS -o /dev/null --pinnedpubkey '${key}' https://pypi.org/ && echo pinned`
    await check(pinned(pin), /pinned/)
    const wrong = await run(pinned('sha256//' + Buffer.alloc(32).toString('base64')))
    assert.equal(wrong.code, 90, 'Expected a public key mismatch: ' + wrong.stderr)
    await check('curl --max-time 25 -fsS https://registry.npmjs.org/is-number/7.0.0', /is-number/)
    await refusedAtTls('npmjs.org')
    await refusedAtTls('example.org')
    await check('npm install --ignore-scripts --no-audit --no-fund --fetch-retries=0 is-number@7.0.0 && test -s node_modules/is-number/index.js && echo installed', /installed/)
    await check('python3 -m pip install --disable-pip-version-check --no-cache-dir --retries 1 --target=/tmp/python idna==3.10', /Successfully installed/)
    await check('chromium --no-sandbox --headless --disable-gpu --disable-dev-shm-usage --user-data-dir=/tmp/network-browser --dump-dom https://example.com', /<title>Example Domain<\/title>/)
    assert.ok(await service.stopContainer(name))
    await service.ensureIsolatedRunning('Probe', id, [], undefined, false)
    await check('curl -fsS https://example.com', /Example Domain/)
    assert.equal(await service['isIdle'](name), true, 'The gateway alone must allow idle eviction')
    // What the runtime itself sends for the agent, such as a message, obeys the same limit.
    assert.match(await (await networks.fetchFor(id)('https://example.com')).text(), /Example Domain/)
    await assert.rejects(networks.fetchFor(id)('https://example.org'), /network limit/)

    await restart('other sites', { mode: 'allowlist', domains: ['pypi.org', '*.amazonaws.com'] })
    await check('cat proof', /kept/)
    await check(pinned(pin), /pinned/)
    await refused('example.com')
    await refusedAtTls('example.com')
    // Anyone can own a bucket below this wildcard.
    await refusedAtTls('x.s3.amazonaws.com')

    await restart('offline', { mode: 'offline' })
    await check('cat proof', /kept/)
    await refused('example.com')
    await refused('pypi.org')

    await restart('no limit again')
    await check('cat proof', /kept/)
    if (!vm) assert.match((await run('cat /proc/net/route')).stdout, /^\S+\s+00000000\s/m)
    failed = false
    console.log('passed')
  } finally {
    // Preserve the original error when the workspace cannot be removed either.
    await service.destroyContainer(name).catch(error => { if (!failed) throw error })
    service.beginShutdown()
  }
}

mkdtemp(join(tmpdir(), 'adf-network-')).then(async dir => {
  try { await probe(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}).catch(error => { console.error(error); process.exitCode = 1 })
