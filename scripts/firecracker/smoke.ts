// Run with npx tsx scripts/firecracker/smoke.ts against a local test engine.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { AgentNetworks } from '../../src/main/services/agent-network'
import { PodmanService, isolatedContainerName } from '../../src/main/services/podman.service'
import { runMcpAuthPreflight } from '../../src/main/services/mcp-auth-preflight'
import { PodmanStdioTransport } from '../../src/main/services/podman-stdio-transport'
import { vmMonitor, vmNetwork, firecrackerImage } from '../../src/main/services/firecracker'

// Check the actual post-boot processes outside the agent-controlled disk.
function checkIsolation(bin: string, name: string) {
  execFileSync(bin, ['exec', name, '/usr/bin/python3', '-I', '-c', `
from pathlib import Path
import sys
mode = sys.argv[1]
pid, = Path("/proc/1/task/1/children").read_text().split()
for process in ("1", pid):
    status = dict(line.split(":", 1) for line in Path(f"/proc/{process}/status").read_text().splitlines())
    assert set(status["Uid"].split()) == {"65532"}
    assert int(status["CapEff"], 16) == 0
    assert int(status["NoNewPrivs"]) == 1
    if process == pid:
        assert int(status["Seccomp"]) == 2
if mode == "jailer":
    jail = Path("/srv/jailer/firecracker/adf/root")
    assert (jail / "firecracker.pid").read_text().strip() == pid
    assert (jail / "control/vsock").is_socket()
if mode == "qemu":
    assert not Path("/dev/kvm").exists()
`, vmMonitor()], { windowsHide: true, timeout: 15000 })
}

async function checkStdio(podmanBin: string, containerName: string) {
  // Exercise the actual MCP transport, including the private env file, stdin
  // framing and a second request through the same guest process.
  const transport = new PodmanStdioTransport({
    podmanBin, containerName, cwd: '/workspace', env: { MARKER: 'guest' },
    command: 'python3', args: ['-u', '-c', `import json, os, sys
for line in sys.stdin:
    print(json.dumps(dict(jsonrpc="2.0", id=json.loads(line)["id"], result=dict(marker=os.environ["MARKER"], cwd=os.getcwd()))))`],
  })
  try {
    await transport.start()
    for (const id of [1, 2]) {
      const reply = new Promise((resolve, reject) => {
        transport.onmessage = resolve
        transport.onerror = reject
        transport.onclose = () => reject(new Error('Guest transport closed'))
      })
      await transport.send({ jsonrpc: '2.0', id, method: 'ping' })
      const timer = setTimeout(() => void transport.close(), 30000)
      try {
        assert.deepEqual(await reply, { jsonrpc: '2.0', id, result: { marker: 'guest', cwd: '/workspace' } })
      } finally {
        clearTimeout(timer)
      }
    }
  } finally {
    await transport.close()
  }
}

/** An image that differs only in its ID, as after an update. */
async function buildUpdate(bin: string, dir: string): Promise<string> {
  await writeFile(join(dir, 'Containerfile'), `FROM ${firecrackerImage()}\nLABEL io.adf.smoke=${randomUUID()}\n`)
  const tag = 'localhost/adf-firecracker:smoke-update'
  execFileSync(bin, ['build', '-q', '--pull=never', '-t', tag, dir], { windowsHide: true, timeout: 300000 })
  return execFileSync(bin, ['image', 'inspect', '--format', '{{.Id}}', tag], { windowsHide: true, encoding: 'utf8' }).trim()
}

async function smoke() {
  firecrackerImage()
  const id = randomUUID()
  const dir = await mkdtemp(join(tmpdir(), 'adf-vm-test-'))
  process.env.ADF_LEASE_DIR = dir
  process.env.ADF_FIRECRACKER_AGENTS = id
  process.env.ADF_COMPUTE_WARM = '0'
  const service = new PodmanService({ networks: new AgentNetworks() })
  let update: string | undefined
  const name = isolatedContainerName('smoke', id)
  const run = async (command: string) => {
    const result = await service.execInContainer(name, '/workspace', command, 330000)
    assert.equal(result.code, 0, command + ' ' + result.stderr)
    return result.stdout
  }

  try {
    const online = vmNetwork(undefined) === 'public'
    await service.ensureIsolatedRunning('smoke', id, online ? ['six'] : [], undefined, false)
    console.log(await run('uname -a'))
    // getent ahostsv4 ignores loopback-only machines (AI_ADDRCONFIG).
    assert.equal(await run(`python3 -c 'import socket; print(socket.gethostbyname("localhost"))'`), '127.0.0.1')
    const bin = await service.findPodman()
    assert.ok(bin)
    if (online) {
      await run('curl -fsS --max-time 12 https://example.com >/dev/null && npm view is-number version --fetch-retries=0 --fetch-timeout=12000 && python3 -c "import six"')
      await run('! curl --connect-timeout 2 -s http://192.0.2.1/')
      // A refused connection alone could mean there is no listener. Check
      // the supervisor's drop counter with a datagram to a documentation address.
      const drops = () => {
        const rules = execFileSync(bin, ['exec', name, 'nft', 'list', 'chain', 'inet', 'adf', 'outbound'], {
          encoding: 'utf8', timeout: 15000, windowsHide: true,
        })
        return Number(/counter packets (\d+) bytes \d+ drop/.exec(rules)?.[1])
      }
      const before = drops()
      await run(`python3 -c 'import socket; socket.socket(socket.AF_INET, socket.SOCK_DGRAM).sendto(b"test", ("192.0.2.99", 9999))'`)
      assert.ok(drops() > before, 'The supervisor must block reserved destinations')
      console.log('Public HTTPS and DNS passed, reserved traffic dropped by the supervisor')
    } else {
      await run('test -z "$(ip route show default)"')
    }
    checkIsolation(bin, name)
    await checkStdio(bin, name)
    if (process.env.ADF_SMOKE_LIVE_OAUTH === '1') {
      assert.ok(online, 'Live OAuth requires a public guest network')
      await service.copyToContainer(join(__dirname, 'check-live-oauth.mjs'), '/workspace/auth.mjs', name)
      const command = 'node'
      const args = ['/workspace/auth.mjs']
      const { chromium } = await import('playwright-core')
      const browser = await chromium.launch({ channel: 'chrome' })
      let callbackOrigin: string | undefined
      try {
        const page = await browser.newPage()
        await runMcpAuthPreflight({ name: 'duende', transport: 'stdio', command, args }, {
          container: { podmanBin: bin, containerName: name, command, args, home: '/workspace' },
        }, {
          log: () => {},
          waitForExitTimeoutMs: 120000,
          openUrl: async url => {
            const auth = new URL(url)
            const callback = new URL(auth.searchParams.get('redirect_uri')!)
            assert.equal(auth.origin, 'https://demo.duendesoftware.com')
            assert.equal(callback.hostname, '127.0.0.1')
            callbackOrigin = callback.origin
            await page.goto(url)
            assert.equal(new URL(page.url()).origin, auth.origin)
            // The public demo identity documented by Duende, in a fresh browser profile.
            await page.getByPlaceholder('Username').fill('alice')
            await page.getByPlaceholder('Password').fill('alice')
            await page.locator('button[value=login]').click()
          },
        })
        await page.getByText('Callback received').waitFor()
        assert.equal(new URL(page.url()).origin, callbackOrigin)
        console.log('Duende OAuth PKCE, browser callback through ADF and authenticated UserInfo passed')
      } finally { await browser.close() }
    }
    if (process.env.ADF_SMOKE_DEX) {
      await service.copyToContainer(process.env.ADF_SMOKE_DEX, '/workspace/issuer', name)
      await service.copyToContainer(join(__dirname, 'check-oauth.py'), '/workspace/oauth.py', name)
      await run('chmod 700 issuer/dex && mkdir -m 700 home')
      const command = 'python3'
      const args = ['/workspace/oauth.py']
      await runMcpAuthPreflight({ name: 'dex', transport: 'stdio', command, args }, {
        container: { podmanBin: bin, containerName: name, command, args, home: '/workspace/home' },
      }, {
        log: () => {},
        waitForExitTimeoutMs: 120000,
        openUrl: async url => {
          const callback = new URL(await run('python3 oauth.py authorize'))
          const expected = new URL(url).searchParams.get('redirect_uri')
          assert.equal(callback.protocol, 'http:')
          assert.equal(callback.hostname, '127.0.0.1')
          assert.equal(callback.origin + callback.pathname, expected)
          const response = await fetch(callback, { redirect: 'error', signal: AbortSignal.timeout(20000) })
          assert.equal(response.status, 200)
        },
      })
      console.log('Dex sign-in completed through the MCP callback tunnel')
    }
    const data = Buffer.from([1, 0, 255, 128])
    await writeFile(join(dir, 'in'), data)
    await service.copyToContainer(join(dir, 'in'), '/workspace/data', name)
    await service.copyFromContainer('/workspace/data', join(dir, 'out'), name)
    assert.deepEqual(await readFile(join(dir, 'out')), data)
    assert.equal((await service.execInContainer(name, '/', 'exit 9')).code, 9)
    await service.ensureIsolatedRunning('smoke', id)
    await service.browserReady(name)
    await service.ensureManagedBrowserUp(name)
    console.log(await run('adf-browser status && curl -fsS http://127.0.0.1:9222/json/version | jq .Browser && xdotool getdisplaygeometry && scrot /tmp/adf-screen.png'))
    await service.copyToContainer(join(__dirname, 'check-webgl.py'), '/workspace/check-webgl.py', name)
    console.log(await run('python3 check-webgl.py || { tail -40 /tmp/adf-browser/chromium.log >&2; exit 1; }'))
    const port = await service.getNovncHostPort(name)
    assert.ok(port)
    const page = await fetch(`http://127.0.0.1:${port}/vnc.html`, { signal: AbortSignal.timeout(15000) })
    assert.ok(page.ok && (await page.text()).includes('noVNC'))
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/websockify`, 'binary')
      const timer = setTimeout(() => socket.terminate(), 15000)
      socket.once('error', reject)
      socket.once('close', () => { clearTimeout(timer); reject(new Error('Missing VNC greeting')) })
      socket.once('message', data => {
        if (data.toString().startsWith('RFB ')) resolve()
        socket.terminate()
      })
    })
    // Don't race shutdown against the background shell installing its handler.
    await run(`nohup sh -c 'trap "sleep 1; echo saved > /workspace/late; exit" TERM; touch /tmp/handler-ready; while :; do sleep .2; done' </dev/null >/dev/null 2>&1 &
      for i in $(seq 1 200); do
        test -e /tmp/handler-ready && exit 0
        sleep .05
      done
      echo "Guest shutdown handler never became ready" >&2
      exit 1`)
    await service.stopIsolated('smoke', id)
    const stopped = JSON.parse(execFileSync(bin, ['container', 'inspect', name, '--format', '{{json .State}}'], {
      windowsHide: true, encoding: 'utf8',
    }))
    console.log('Guest shutdown', stopped.Status, stopped.ExitCode, stopped.Error, 'OOM', stopped.OOMKilled)
    assert.equal(stopped.ExitCode, 0, 'The guest did not confirm the flush')
    assert.equal(await service.getNovncHostPort(name), null)
    await service.ensureIsolatedRunning('smoke', id, [], undefined, false)
    checkIsolation(bin, name)
    await service.copyFromContainer('/workspace/data', join(dir, 'after-restart'), name)
    assert.deepEqual(await readFile(join(dir, 'after-restart')), data)
    assert.equal(await run('cat late'), 'saved')
    await service.stopIsolated('smoke', id)
    update = await mkdtemp(join(tmpdir(), 'adf-vm-update-')).then(context => buildUpdate(bin, context).finally(() => rm(context, { recursive: true, force: true })))
    process.env.ADF_FIRECRACKER_IMAGE = update
    await service.ensureIsolatedRunning('smoke', id, [], undefined, false)
    checkIsolation(bin, name)
    assert.equal(await run('cat late'), 'saved')
    console.log('The disk moved to an updated image')
    if (process.env.ADF_SMOKE_DEX) await run('test -s home/token.json && test "$(stat -c %a home/token.json)" = 600')
    console.log(vmMonitor(), 'smoke passed', vmNetwork(undefined))
  } finally {
    service.beginShutdown()
    await service.pendingStarts()
    if ((await service.listContainers()).some(c => c.name === name)) assert.ok(await service.destroyContainer(name))
    const bin = await service.findPodman()
    if (bin && update) execFileSync(bin, ['rmi', update], { windowsHide: true })
    await rm(dir, { recursive: true, force: true })
  }
}

void smoke()
