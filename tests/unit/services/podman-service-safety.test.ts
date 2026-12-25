import { AgentNetworks } from '../../../src/main/services/agent-network'
import { describe, expect, it, vi } from 'vitest'
import {
  PodmanService,
  normalizeBrowserHostIdentity,
  selectBrowserRuntimeCompatibility,
} from '../../../src/main/services/podman.service'

describe('browser container platform compatibility', () => {
  it('normalizes host timezone and locale hints without accepting shell input', () => {
    expect(normalizeBrowserHostIdentity('America/New_York', 'en-US')).toEqual({
      timezone: 'America/New_York',
      locale: 'en-US',
    })
    expect(normalizeBrowserHostIdentity('UTC; touch /tmp/nope', 'en-US;bad')).toEqual({
      timezone: 'UTC',
      locale: 'en-US',
    })
  })

  it('masks SME on Apple Silicon VMs that advertise SME without SVE', () => {
    expect(selectBrowserRuntimeCompatibility('darwin', 'arm64', ['fp', 'asimd', 'sme', 'sme2'])).toEqual({
      maskSme: true,
      reason: 'arm64-sme-without-sve',
    })
  })

  it('masks SME conservatively when Apple Silicon VM features cannot be read', () => {
    expect(selectBrowserRuntimeCompatibility('darwin', 'aarch64')).toEqual({
      maskSme: true,
      reason: 'arm64-features-unknown',
    })
  })

  it.each([
    ['darwin', 'amd64', ['sme']],
    ['win32', 'amd64', undefined],
    ['linux', 'amd64', undefined],
    ['darwin', 'arm64', ['fp', 'asimd', 'sme', 'sve']],
  ] as const)('keeps the native runtime on %s/%s when compatible', (host, arch, features) => {
    expect(selectBrowserRuntimeCompatibility(host, arch, features)).toEqual({})
  })
})

describe('PodmanService managed container safety', () => {
  it('returns structured ownership and assignment metadata', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    vi.spyOn(service, 'findPodman').mockResolvedValue('/usr/bin/podman')
    const exec0 = vi.fn().mockResolvedValue({
      code: 0,
      stderr: '',
      // Shape of a real `podman ps --format json` row: labels are an object,
      // names an array, and the agent name may contain spaces.
      stdout: JSON.stringify([{
        Id: 'abc123def4567890',
        Names: ['adf-research-12345678'],
        State: 'running',
        Status: 'Up 2 hours',
        Image: 'node:20-slim',
        Created: 1_753_084_800,
        CreatedAt: '2 days ago',
        Labels: {
          'io.adf.managed': 'true',
          'io.adf.kind': 'agent',
          'io.adf.agent-id': 'agent-1',
          'io.adf.agent-name': 'Research Desk',
        },
      }]),
    })
    ;(service as any).exec0 = exec0

    await expect(service.listContainers()).resolves.toEqual([expect.objectContaining({
      id: 'abc123def456',
      name: 'adf-research-12345678',
      running: true,
      image: 'node:20-slim',
      createdAt: new Date(1_753_084_800_000).toISOString(),
      managed: true,
      scope: 'dedicated',
      agentId: 'agent-1',
      agentName: 'Research Desk',
    })])
    expect(exec0.mock.calls[0][1]).toEqual(['ps', '-a', '--filter', 'name=adf-', '--format', 'json'])
  })

  it('marks containers created before the managed labels as legacy', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    vi.spyOn(service, 'findPodman').mockResolvedValue('/usr/bin/podman')
    ;(service as any).exec0 = vi.fn().mockResolvedValue({
      code: 0,
      stderr: '',
      stdout: JSON.stringify([{
        Id: 'b7ed5ade8c92aaaa',
        Names: ['adf-mcp'],
        State: 'exited',
        Status: 'Exited (137) 4 weeks ago',
        Image: 'node:20-slim',
        Labels: {},
      }]),
    })

    await expect(service.listContainers()).resolves.toEqual([expect.objectContaining({
      name: 'adf-mcp',
      running: false,
      managed: false,
      scope: 'legacy',
    })])
  })

  it('removes an unlabeled container so it can be recreated as managed', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    vi.spyOn(service, 'findPodman').mockResolvedValue('/usr/bin/podman')
    const exec0 = vi.fn().mockResolvedValue({ code: 0, stdout: '', stderr: '' })
    ;(service as any).exec0 = exec0

    await expect(service.destroyContainer('adf-legacy-agent')).resolves.toBe(true)
    expect(exec0.mock.calls.map((call) => call[1][0])).toEqual(['inspect', 'rm'])
  })

  it('refuses to remove a container outside the ADF namespace', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    vi.spyOn(service, 'findPodman').mockResolvedValue('/usr/bin/podman')
    const exec0 = vi.fn().mockResolvedValue({ code: 0, stdout: '', stderr: '' })
    ;(service as any).exec0 = exec0

    await expect(service.destroyContainer('other-container')).rejects.toThrow('outside the ADF namespace')
    expect(exec0).not.toHaveBeenCalled()
  })

  it('creates a native container with the process-local Chromium compatibility wrapper', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    const exec0 = vi.fn(async (_bin: string, args: string[]) => {
      if (args[0] === 'container' && args[1] === 'inspect') {
        return { code: 1, stdout: '', stderr: 'not found' }
      }
      return { code: 0, stdout: '', stderr: '' }
    })
    ;(service as any).exec0 = exec0
    ;(service as any).requirePodman = vi.fn().mockResolvedValue('/usr/bin/podman')
    ;(service as any).getBrowserRuntimeCompatibility = vi.fn().mockResolvedValue({
      maskSme: true,
      reason: 'arm64-sme-without-sve',
    })
    ;(service as any).allocateNovncPort = vi.fn().mockResolvedValue(36080)
    ;(service as any).ensureBrowserCompatibility = vi.fn().mockResolvedValue(undefined)
    ;(service as any).verifyBrowserRuntime = vi.fn().mockResolvedValue(undefined)
    ;(service as any).ensureBrowserStack = vi.fn().mockResolvedValue(undefined)

    await (service as any).ensureContainerRunning('/usr/bin/podman', 'adf-agent-12345678', {
      kind: 'agent',
      agentId: 'agent-1',
      agentName: 'Agent',
      browser: true,
    })

    const runCall = exec0.mock.calls.find(([, args]) => args[0] === 'run')
    expect(runCall?.[1]).toEqual(expect.arrayContaining([
      '--init',
      'adf-npx-cache:/var/cache/adf-npm',
      'npm_config_cache=/var/cache/adf-npm',
      'io.adf.runtime.platform=native',
      'io.adf.runtime.browser-compat=mask-sme',
      'io.adf.runtime.schema=4',
      'PUPPETEER_EXECUTABLE_PATH=/usr/local/bin/chromium',
      'CHROME_BIN=/usr/local/bin/chromium',
      'PLAYWRIGHT_MCP_CDP_ENDPOINT=http://127.0.0.1:9222',
    ]))
    expect(runCall?.[1]).not.toContain('--platform')
    expect((service as any).ensureBrowserCompatibility).toHaveBeenCalled()
    // Browser bring-up is kicked off in the background, not awaited on the
    // container-start path — await the memoized promise to observe it.
    await service.browserReady('adf-agent-12345678')
    expect((service as any).ensureBrowserStack).toHaveBeenCalled()
  })

  it('upgrades a preexisting running container in place', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    const exec0 = vi.fn().mockResolvedValue({ code: 0, stdout: 'true', stderr: '' })
    ;(service as any).exec0 = exec0
    ;(service as any).requirePodman = vi.fn().mockResolvedValue('/usr/bin/podman')
    ;(service as any).getBrowserRuntimeCompatibility = vi.fn().mockResolvedValue({ maskSme: true })
    ;(service as any).ensureBrowserCompatibility = vi.fn().mockResolvedValue(undefined)
    ;(service as any).verifyBrowserRuntime = vi.fn().mockResolvedValue(undefined)
    ;(service as any).ensureBrowserStack = vi.fn().mockResolvedValue(undefined)

    await (service as any).ensureContainerRunning('/usr/bin/podman', 'adf-agent-12345678', {
      kind: 'agent',
      agentId: 'agent-1',
      agentName: 'Agent',
      browser: true,
    })

    expect(exec0).not.toHaveBeenCalledWith('/usr/bin/podman', expect.arrayContaining(['rename']), expect.anything())
    expect(exec0).not.toHaveBeenCalledWith('/usr/bin/podman', expect.arrayContaining(['run']), expect.anything())
    expect((service as any).ensureBrowserCompatibility).toHaveBeenCalledWith(
      '/usr/bin/podman', 'adf-agent-12345678', { maskSme: true },
    )
  })

  it('runs the renderer probe without inheriting the visible DISPLAY', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    const exec0 = vi.fn().mockResolvedValue({ code: 0, stdout: '', stderr: '' })
    ;(service as any).exec0 = exec0
    await (service as any).verifyBrowserRuntime('/usr/bin/podman', 'adf-agent-12345678')

    const probeCall = exec0.mock.calls.find(([, args]) => args[0] === 'exec' && args[4]?.includes('adf-browser-probe'))
    expect(probeCall?.[1][4]).toContain('env -u DISPLAY chromium')
  })

  it('shares one display readiness gate across concurrent callers', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    vi.spyOn(service, 'getNovncHostPort').mockResolvedValue(36080)
    ;(service as any).requirePodman = vi.fn().mockResolvedValue('/usr/bin/podman')
    ;(service as any).exec0 = vi.fn().mockResolvedValue({ code: 0, stdout: 'yes', stderr: '' })

    const first = (service as any).ensureBrowserStack('adf-agent-12345678')
    const second = (service as any).ensureBrowserStack('adf-agent-12345678')

    expect(second).toBe(first)
    await expect(first).resolves.toBeUndefined()
    expect((service as any).record('adf-agent-12345678').run.stackStarted).toBe(true)
  })

  it('provides the Chromium wrapper path to container MCP transports', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    ;(service as any).requirePodman = vi.fn().mockResolvedValue('/usr/bin/podman')
    ;(service as any).getBrowserRuntimeCompatibility = vi.fn().mockResolvedValue({ maskSme: true })

    await expect(service.getBrowserRuntimeEnv()).resolves.toEqual({
      PLAYWRIGHT_MCP_CDP_ENDPOINT: 'http://127.0.0.1:9222',
      TZ: expect.any(String),
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      PUPPETEER_EXECUTABLE_PATH: '/usr/local/bin/chromium',
      CHROME_BIN: '/usr/local/bin/chromium',
    })
  })

  it('starts ADF-owned Chromium with a persistent profile and loopback-only CDP', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    const exec0 = vi.fn(async (_bin: string, args: string[]) => {
      if (args[0] === 'exec' && args[2] === 'wget') {
        return { code: 1, stdout: '', stderr: 'not ready' }
      }
      return { code: 0, stdout: '', stderr: '' }
    })
    ;(service as any).exec0 = exec0
    ;(service as any).getBrowserRuntimeCompatibility = vi.fn().mockResolvedValue({})
    ;(service as any).getBrowserHostIdentity = vi.fn().mockReturnValue({ timezone: 'America/New_York', locale: 'en-US' })

    await (service as any).ensureManagedBrowser('/usr/bin/podman', 'adf-agent-12345678')

    // The launch lives in the adf-browser control script, installed as a base64
    // blob; the detached exec only starts its supervisor.
    // Installed atomically: written to .tmp, chmod, then renamed over the live script.
    const installCall = exec0.mock.calls.find(([, args]) => args[0] === 'exec' && args[3] === '-c' && String(args[4]).includes("> '/usr/local/bin/adf-browser.tmp'"))
    expect(String(installCall?.[1][4])).toContain("mv -f '/usr/local/bin/adf-browser.tmp' '/usr/local/bin/adf-browser'")
    const blob = /printf '%s' '([A-Za-z0-9+/=]+)' \| base64 -d/.exec(String(installCall?.[1][4] ?? ''))?.[1] ?? ''
    const script = Buffer.from(blob, 'base64').toString('utf8')
    expect(script).toContain("TZ='America/New_York'")
    expect(script).toContain("PROFILE='/var/lib/adf/browser-profile'")
    expect(script).toContain('--user-data-dir="$PROFILE"')
    expect(script).toContain('--remote-debugging-address=127.0.0.1')
    expect(script).toContain('--remote-debugging-port=9222')
    expect(script).not.toContain('--enable-automation')

    // Desktop boot opens the browser through the script (which returns once CDP answers).
    const startCall = exec0.mock.calls.find(([, args]) => args[0] === 'exec' && String(args[4] ?? '').includes("'/usr/local/bin/adf-browser' start"))
    expect(startCall).toBeDefined()
  })

  it('opens the managed browser on demand for a CDP consumer and surfaces a hold', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    const exec0 = vi.fn().mockResolvedValue({ code: 0, stdout: '', stderr: '' })
    ;(service as any).exec0 = exec0
    ;(service as any).requirePodman = vi.fn().mockResolvedValue('/usr/bin/podman')
    const kick = vi.fn()
    ;(service as any).kickBrowserReady = kick

    // The shared container has no managed browser: nothing to do, ever.
    await service.ensureManagedBrowserUp('adf-mcp')
    expect(kick).not.toHaveBeenCalled()

    // Desktop not booted yet: only kick the boot, never block the MCP spawn.
    await service.ensureManagedBrowserUp('adf-agent-12345678')
    expect(kick).toHaveBeenCalledWith('adf-agent-12345678')
    expect(exec0).not.toHaveBeenCalled()

    // Desktop running: start the browser through the control script.
    ;(service as any).record('adf-agent-12345678').run.stackStarted = true
    await service.ensureManagedBrowserUp('adf-agent-12345678')
    const call = exec0.mock.calls[0][1]
    expect(call.slice(0, 4)).toEqual(['exec', 'adf-agent-12345678', 'sh', '-c'])
    expect(call[4]).toBe("'/usr/local/bin/adf-browser' start")

    // Held down by `adf-browser stop` (exit 3): the consumer learns why.
    exec0.mockResolvedValueOnce({ code: 3, stdout: '', stderr: "managed Chromium is held down by 'adf-browser stop'; run 'adf-browser resume'\n" })
    await expect(service.ensureManagedBrowserUp('adf-agent-12345678')).rejects.toThrow("held down by 'adf-browser stop'")
  })

  it('does not fail the desktop stack when the browser cannot open at boot', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    const exec0 = vi.fn(async (_bin: string, args: string[]) => {
      if (args[0] === 'exec' && String(args[4] ?? '').includes("'/usr/local/bin/adf-browser' start")) {
        return { code: 3, stdout: '', stderr: 'held' }
      }
      return { code: 0, stdout: '', stderr: '' }
    })
    ;(service as any).exec0 = exec0
    ;(service as any).getBrowserRuntimeCompatibility = vi.fn().mockResolvedValue({})
    ;(service as any).getBrowserHostIdentity = vi.fn().mockReturnValue({ timezone: 'UTC', locale: 'en-US' })
    await expect((service as any).ensureManagedBrowser('/usr/bin/podman', 'adf-agent-12345678')).resolves.toBeUndefined()
  })

  it('creates isolation-capable containers with NET_ADMIN and the peer-isolation label', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    const exec0 = vi.fn(async (_bin: string, args: string[]) => {
      if (args[0] === 'container' && args[1] === 'inspect') return { code: 1, stdout: '', stderr: 'no such container' }
      return { code: 0, stdout: '', stderr: '' }
    })
    ;(service as any).exec0 = exec0
    ;(service as any).getBrowserRuntimeCompatibility = vi.fn().mockResolvedValue({})
    ;(service as any).getBrowserHostIdentity = vi.fn().mockReturnValue({ timezone: 'UTC', locale: 'en-US' })
    ;(service as any).allocateNovncPort = vi.fn().mockResolvedValue(36080)
    ;(service as any).ensureBrowserCompatibility = vi.fn().mockResolvedValue(undefined)

    await (service as any).ensureContainerRunning('/usr/bin/podman', 'adf-agent-12345678', { kind: 'agent', agentId: 'agent-1234', agentName: 'a', browser: false })

    const runCall = exec0.mock.calls.find(([, args]) => args[0] === 'run' && args.includes('adf-agent-12345678'))
    const runArgs = runCall?.[1] ?? []
    expect(runArgs).toEqual(expect.arrayContaining(['--cap-add', 'NET_ADMIN']))
    const labelIdx = runArgs.indexOf('io.adf.peer-isolation=v1')
    expect(labelIdx).toBeGreaterThan(-1)
    expect(runArgs[labelIdx - 1]).toBe('--label')
  })

  it('applyPeerFirewall runs only for labelled (isolation-capable) containers', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    const calls: string[][] = []
    const exec0 = vi.fn(async (_bin: string, args: string[]) => {
      calls.push(args)
      if (args[0] === 'inspect' && String(args[3] ?? '').includes('peer-isolation')) {
        // First container carries the label, second does not.
        return { code: 0, stdout: (args[1] === 'adf-new' ? 'v1' : ''), stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    })
    ;(service as any).exec0 = exec0

    await (service as any).applyPeerFirewall('/usr/bin/podman', 'adf-new')
    await (service as any).applyPeerFirewall('/usr/bin/podman', 'adf-old')

    const execRuns = calls.filter((a) => a[0] === 'exec')
    expect(execRuns).toHaveLength(1)
    expect(execRuns[0][1]).toBe('adf-new')
    expect(String(execRuns[0][4])).toContain('nft add rule inet adf input')
    expect(String(execRuns[0][4])).toContain('ct state new drop')
  })

  it('refuses lifecycle changes for unlabeled containers', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    vi.spyOn(service, 'findPodman').mockResolvedValue('/usr/bin/podman')
    const exec0 = vi.fn().mockResolvedValue({ code: 0, stdout: '', stderr: '' })
    ;(service as any).exec0 = exec0

    await expect(service.stopContainer('adf-user-container')).rejects.toThrow('not labeled as ADF-managed')
    expect(exec0).toHaveBeenCalledTimes(1)
    expect(exec0.mock.calls[0][1][0]).toBe('inspect')
  })

  it('installs only declared pip packages without shell interpolation', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    const exec0 = vi.fn().mockResolvedValue({ code: 0, stdout: '', stderr: '' })
    ;(service as any).exec0 = exec0

    await (service as any).ensurePipPackages('/usr/bin/podman', 'adf-agent-12345678', ['requests==2.32.4', 'httpx'])

    expect(exec0).toHaveBeenCalledWith('/usr/bin/podman', [
      'exec', 'adf-agent-12345678', 'python3', '-m', 'pip', 'install',
      '--disable-pip-version-check', '--break-system-packages', 'requests==2.32.4', 'httpx',
    ], 300_000)
  })

  it('redacts environment values from inspect output', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    vi.spyOn(service, 'findPodman').mockResolvedValue('/usr/bin/podman')
    ;(service as any).exec0 = vi.fn(async (_bin: string, args: string[]) => {
      if (args[0] === 'inspect') {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify([{ Id: 'abc', Name: '/adf-mcp', State: { Status: 'running' }, Config: { Image: 'node:20', Env: ['TOKEN=secret-value', 'MODE=dev'] } }]),
        }
      }
      return { code: 0, stdout: '', stderr: '' }
    })

    const detail = await service.getContainerDetail('adf-mcp')
    expect(detail.inspect).toContain('TOKEN=<redacted>')
    expect(detail.inspect).not.toContain('secret-value')
  })
})

describe('PodmanService lifecycle hardening', () => {
  it('memoizes ensureRunning so repeated calls do no extra podman work', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    vi.spyOn(service, 'findPodman').mockResolvedValue('/usr/bin/podman')
    const ensureMachine = vi.fn().mockResolvedValue(undefined)
    const ensureContainerRunning = vi.fn().mockResolvedValue(undefined)
    ;(service as any).ensureMachine = ensureMachine
    ;(service as any).ensureContainerRunning = ensureContainerRunning
    ;(service as any).applyPeerFirewall = vi.fn().mockResolvedValue(undefined)
    ;(service as any).applyContainerMemoryLimit = vi.fn().mockResolvedValue(true)

    const first = service.ensureRunning()
    const second = service.ensureRunning()
    expect(second).toBe(first)
    await first
    await service.ensureRunning()
    expect(ensureContainerRunning).toHaveBeenCalledTimes(1)
    expect((service as any).applyContainerMemoryLimit).toHaveBeenCalledTimes(1)
  })

  it('clears the ensureRunning memo on failure so recovery retries', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    vi.spyOn(service, 'findPodman').mockResolvedValue('/usr/bin/podman')
    ;(service as any).ensureMachine = vi.fn().mockResolvedValue(undefined)
    const ensureContainerRunning = vi.fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue(undefined)
    ;(service as any).ensureContainerRunning = ensureContainerRunning
    ;(service as any).applyPeerFirewall = vi.fn().mockResolvedValue(undefined)
    ;(service as any).applyContainerMemoryLimit = vi.fn().mockResolvedValue(true)

    await expect(service.ensureRunning()).rejects.toThrow('boom')
    await expect(service.ensureRunning()).resolves.toBeUndefined()
    expect(ensureContainerRunning).toHaveBeenCalledTimes(2)
  })

  it('clears the ensureRunning memo when the shared container is observed dead', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    vi.spyOn(service, 'findPodman').mockResolvedValue('/usr/bin/podman')
    ;(service as any).ensureMachine = vi.fn().mockResolvedValue(undefined)
    const ensureContainerRunning = vi.fn().mockResolvedValue(undefined)
    ;(service as any).ensureContainerRunning = ensureContainerRunning
    ;(service as any).applyPeerFirewall = vi.fn().mockResolvedValue(undefined)
    ;(service as any).applyContainerMemoryLimit = vi.fn().mockResolvedValue(true)
    await service.ensureRunning()

    ;(service as any).noteContainerExec('adf-mcp', { code: 1, stderr: 'Error: container adf-mcp is not running' })
    await service.ensureRunning()
    expect(ensureContainerRunning).toHaveBeenCalledTimes(2)
  })

  it('caches ensureWorkspace per container+path until invalidated', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    ;(service as any).requirePodman = vi.fn().mockResolvedValue('/usr/bin/podman')
    const exec0 = vi.fn().mockResolvedValue({ code: 0, stdout: '', stderr: '' })
    ;(service as any).exec0 = exec0

    await service.ensureWorkspace('adf-mcp', '/workspace/agent-1')
    await service.ensureWorkspace('adf-mcp', '/workspace/agent-1')
    expect(exec0).toHaveBeenCalledTimes(1)

    await service.ensureWorkspace('adf-mcp', '/workspace/agent-2')
    expect(exec0).toHaveBeenCalledTimes(2)

    ;(service as any).invalidateContainer('adf-mcp')
    await service.ensureWorkspace('adf-mcp', '/workspace/agent-1')
    expect(exec0).toHaveBeenCalledTimes(3)
  })

  it('does not cache a failed ensureWorkspace', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    ;(service as any).requirePodman = vi.fn().mockResolvedValue('/usr/bin/podman')
    const exec0 = vi.fn()
      .mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'exec failed' })
      .mockResolvedValue({ code: 0, stdout: '', stderr: '' })
    ;(service as any).exec0 = exec0

    await service.ensureWorkspace('adf-mcp', '/workspace/agent-1')
    await service.ensureWorkspace('adf-mcp', '/workspace/agent-1')
    expect(exec0).toHaveBeenCalledTimes(2)
  })

  it('shares an in-flight mkdir only for the same container run', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    ;(service as any).requirePodman = vi.fn().mockResolvedValue('/usr/bin/podman')
    let releaseFirst!: (result: { code: number; stdout: string; stderr: string }) => void
    const firstExec = new Promise<{ code: number; stdout: string; stderr: string }>(resolve => { releaseFirst = resolve })
    const exec0 = vi.fn().mockReturnValueOnce(firstExec).mockResolvedValue({ code: 0, stdout: '', stderr: '' })
    ;(service as any).exec0 = exec0

    const first = service.ensureWorkspace('adf-mcp', '/workspace/agent-1')
    const shared = service.ensureWorkspace('adf-mcp', '/workspace/agent-1')
    await Promise.resolve()
    expect(exec0).toHaveBeenCalledTimes(1)

    ;(service as any).invalidateContainer('adf-mcp')
    await service.ensureWorkspace('adf-mcp', '/workspace/agent-1')
    releaseFirst({ code: 1, stdout: '', stderr: 'container is not running' })
    await Promise.all([first, shared])
    await service.ensureWorkspace('adf-mcp', '/workspace/agent-1')
    expect(exec0).toHaveBeenCalledTimes(2)
  })

  it('pendingStarts resolves only after in-flight starts settle', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    ;(service as any).record('adf-agent-12345678').starting = gate

    let settled = false
    const waiter = service.pendingStarts().then(() => { settled = true })
    await new Promise((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)

    ;(service as any).record('adf-agent-12345678').starting = undefined
    release()
    await waiter
    expect(settled).toBe(true)
  })

  it('gives stop calls headroom over the container stop grace period', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    vi.spyOn(service, 'findPodman').mockResolvedValue('/usr/bin/podman')
    const exec0 = vi.fn(async (_bin: string, args: string[]) => {
      if (args[0] === 'inspect') return { code: 0, stdout: JSON.stringify({ 'io.adf.managed': 'true' }), stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    })
    ;(service as any).exec0 = exec0

    await service.stopContainer('adf-agent-12345678')
    // `stop -t 5` gives the container 5s of its own grace — the exec timeout
    // must exceed that comfortably.
    expect(exec0).toHaveBeenCalledWith('/usr/bin/podman', ['stop', '-t', '5', 'adf-agent-12345678'], 12_000)
  })

  it('flags exec timeouts distinctly from real failures', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    const timedOut = await (service as any).exec0(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], 500)
    expect(timedOut.timedOut).toBe(true)
    expect(timedOut.code).toBe(1)

    const failed = await (service as any).exec0(process.execPath, ['-e', 'process.exit(3)'], 15_000)
    expect(failed.code).toBe(1)
    expect(failed.timedOut).toBe(false)

    const ok = await (service as any).exec0(process.execPath, ['-e', ''], 15_000)
    expect(ok.code).toBe(0)
    expect(ok.timedOut).toBe(false)
  })

  it('retries a timed-out container inspect with a long timeout instead of recreating', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    const exec0 = vi.fn(async (_bin: string, args: string[], timeout?: number) => {
      if (args[0] === 'container' && args[1] === 'inspect') {
        if (timeout === 7_000) return { code: 1, stdout: '', stderr: '', timedOut: true }
        return { code: 0, stdout: 'true', stderr: '', timedOut: false }
      }
      return { code: 0, stdout: '', stderr: '', timedOut: false }
    })
    ;(service as any).exec0 = exec0
    ;(service as any).getBrowserRuntimeCompatibility = vi.fn().mockResolvedValue({})
    ;(service as any).ensureBrowserCompatibility = vi.fn().mockResolvedValue(undefined)

    await (service as any).ensureContainerRunning('/usr/bin/podman', 'adf-mcp', { kind: 'shared' })

    // The long-timeout retry saw the running container — no create attempted.
    expect(exec0.mock.calls.some(([, args]) => args[0] === 'run')).toBe(false)
    const retry = exec0.mock.calls.find(([, args, timeout]) => args[1] === 'inspect' && timeout === 30_000)
    expect(retry).toBeTruthy()
  })

  it('treats "name already in use" on create as an existing container', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    let created = false
    const exec0 = vi.fn(async (_bin: string, args: string[]) => {
      if (args[0] === 'container' && args[1] === 'inspect') {
        if (!created) return { code: 1, stdout: '', stderr: 'no such container', timedOut: false }
        return { code: 0, stdout: 'true', stderr: '', timedOut: false }
      }
      if (args[0] === 'run') {
        created = true
        return { code: 1, stdout: '', stderr: 'Error: creating container storage: the container name "adf-mcp" is already in use', timedOut: false }
      }
      return { code: 0, stdout: '', stderr: '', timedOut: false }
    })
    ;(service as any).exec0 = exec0
    ;(service as any).getBrowserRuntimeCompatibility = vi.fn().mockResolvedValue({})
    ;(service as any).ensureBrowserCompatibility = vi.fn().mockResolvedValue(undefined)

    await expect(
      (service as any).ensureContainerRunning('/usr/bin/podman', 'adf-mcp', { kind: 'shared' })
    ).resolves.toBeUndefined()
  })

  it('does not clear a pending ensureRunning memo on dead-container signals', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    vi.spyOn(service, 'findPodman').mockResolvedValue('/usr/bin/podman')
    ;(service as any).ensureMachine = vi.fn().mockResolvedValue(undefined)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const ensureContainerRunning = vi.fn().mockImplementation(() => gate)
    ;(service as any).ensureContainerRunning = ensureContainerRunning
    ;(service as any).applyPeerFirewall = vi.fn().mockResolvedValue(undefined)
    ;(service as any).applyContainerMemoryLimit = vi.fn().mockResolvedValue(true)

    const first = service.ensureRunning()
    await new Promise((resolve) => setImmediate(resolve))
    // A stale exec against the old run reports the container dead while the
    // bring-up is still in flight — this must NOT clear the pending memo.
    ;(service as any).noteContainerExec('adf-mcp', { code: 1, stderr: 'Error: container adf-mcp is not running' })
    expect(service.ensureRunning()).toBe(first)
    release()
    await first
    expect(ensureContainerRunning).toHaveBeenCalledTimes(1)

    // Once settled, the same signal invalidates the memo as before.
    ;(service as any).noteContainerExec('adf-mcp', { code: 1, stderr: 'Error: container adf-mcp is not running' })
    await service.ensureRunning()
    expect(ensureContainerRunning).toHaveBeenCalledTimes(2)
  })

  it('rejects ensure calls fast after beginShutdown and still resolves pendingStarts', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    service.beginShutdown()
    await expect(service.ensureRunning()).rejects.toThrow('shutting down')
    await expect(
      service.ensureIsolatedRunning('agent-1', '11111111-1111-1111-1111-111111111111')
    ).rejects.toThrow('shutting down')
    await expect(service.pendingStarts()).resolves.toBeUndefined()
  })

  it('does not cache a workspace ensured against a previous container run', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    ;(service as any).requirePodman = vi.fn().mockResolvedValue('/usr/bin/podman')
    let calls = 0
    const exec0 = vi.fn().mockImplementation(async () => {
      calls++
      // Simulate the container restarting while mkdir was in flight.
      if (calls === 1) (service as any).invalidateContainer('adf-mcp')
      return { code: 0, stdout: '', stderr: '', timedOut: false }
    })
    ;(service as any).exec0 = exec0

    await service.ensureWorkspace('adf-mcp', '/workspace/agent-1')
    // The success belonged to the old run — must not be cached for the new one.
    await service.ensureWorkspace('adf-mcp', '/workspace/agent-1')
    expect(exec0).toHaveBeenCalledTimes(2)
  })

  it('gives the first machine list of a session a long timeout', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    try {
      const service = new PodmanService({ networks: new AgentNetworks() })
      const exec0 = vi.fn().mockResolvedValue({ code: 0, stdout: 'true', stderr: '', timedOut: false })
      ;(service as any).exec0 = exec0

      await (service as any).ensureMachine('/usr/bin/podman')
      expect(exec0).toHaveBeenCalledWith('/usr/bin/podman', ['machine', 'list', '--format', '{{.Running}}', '--noheading'], 30_000)

      exec0.mockClear()
      await (service as any).ensureMachine('/usr/bin/podman')
      expect(exec0).toHaveBeenCalledWith('/usr/bin/podman', ['machine', 'list', '--format', '{{.Running}}', '--noheading'], 7_000)
    } finally {
      Object.defineProperty(process, 'platform', descriptor)
    }
  })

  it('steps a lagging Podman machine clock before provisioning a container', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    try {
      const service = new PodmanService({ networks: new AgentNetworks() })
      const hostNow = Math.round(Date.now() / 1000)
      const exec0 = vi.fn(async (_bin: string, args: string[]) => {
        if (args[0] === 'container' && args[1] === 'inspect') {
          return { code: 1, stdout: '', stderr: 'no such container', timedOut: false }
        }
        if (args[0] === 'machine' && args[1] === 'ssh' && args[2] === 'date +%s') {
          // 10h49m behind: the VM slept with the host and chrony has not caught up.
          return { code: 0, stdout: String(hostNow - 38_945), stderr: '', timedOut: false }
        }
        return { code: 0, stdout: '', stderr: '', timedOut: false }
      })
      ;(service as any).exec0 = exec0
      ;(service as any).getBrowserRuntimeCompatibility = vi.fn().mockResolvedValue({})
      ;(service as any).ensureBrowserCompatibility = vi.fn().mockResolvedValue(undefined)

      await (service as any).ensureContainerRunning('/usr/bin/podman', 'adf-mcp', { kind: 'shared' })

      const calls = exec0.mock.calls.map(([, args]) => args)
      const stepAt = calls.findIndex((args) => args[0] === 'machine' && args[1] === 'ssh' && /^sudo date -u -s @\d+$/.test(args[2]))
      const runAt = calls.findIndex((args) => args[0] === 'run')
      expect(stepAt).toBeGreaterThan(-1)
      expect(runAt).toBeGreaterThan(stepAt)
    } finally {
      Object.defineProperty(process, 'platform', descriptor)
    }
  })

  it('leaves the Podman machine clock alone when it matches the host', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    try {
      const service = new PodmanService({ networks: new AgentNetworks() })
      const exec0 = vi.fn(async (_bin: string, args: string[]) => {
        if (args[0] === 'machine' && args[1] === 'ssh' && args[2] === 'date +%s') {
          return { code: 0, stdout: String(Math.round(Date.now() / 1000) - 3), stderr: '', timedOut: false }
        }
        return { code: 0, stdout: '', stderr: '', timedOut: false }
      })
      ;(service as any).exec0 = exec0
      await (service as any).syncMachineClock('/usr/bin/podman', { force: true })
      expect(exec0.mock.calls.some(([, args]) => args[0] === 'machine' && args[1] === 'ssh' && /sudo date/.test(args[2]))).toBe(false)
    } finally {
      Object.defineProperty(process, 'platform', descriptor)
    }
  })

  it('records a failed provision so the container list can show and retry it', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    const exec0 = vi.fn(async (_bin: string, args: string[]) => {
      if (args[0] === 'container' && args[1] === 'inspect') {
        return { code: 1, stdout: '', stderr: 'no such container', timedOut: false }
      }
      if (args[0] === 'exec' && args.includes('sh') && args.some(arg => arg.includes('apt-get'))) {
        return {
          code: 1,
          stdout: '',
          stderr: 'W: some warning\nE: Release file for http://deb.debian.org/debian/dists/bookworm/InRelease is not valid yet (invalid for another 10h 49min 5s).',
          timedOut: false,
        }
      }
      if (args[0] === 'ps') return { code: 0, stdout: '[]', stderr: '', timedOut: false }
      return { code: 0, stdout: '', stderr: '', timedOut: false }
    })
    ;(service as any).exec0 = exec0
    vi.spyOn(service, 'findPodman').mockResolvedValue('/usr/bin/podman')
    ;(service as any).syncMachineClock = vi.fn().mockResolvedValue(undefined)
    ;(service as any).getBrowserRuntimeCompatibility = vi.fn().mockResolvedValue({})
    ;(service as any).ensureBrowserCompatibility = vi.fn().mockResolvedValue(undefined)
    ;(service as any).allocateNovncPort = vi.fn().mockResolvedValue(36080)
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(
      (service as any).ensureContainerRunning('/usr/bin/podman', 'adf-agent-12345678', { kind: 'agent', agentId: 'agent-1', agentName: 'Agent', browser: false })
    ).rejects.toThrow(/Package installation failed.*not valid yet.*clock/)
    // The half-provisioned container is removed, and the failure is logged
    // by the service itself — callers that swallow the rejection still leave a trace.
    expect(exec0.mock.calls.some(([, args]) => args[0] === 'rm' && args[1] === '-f' && args[2] === 'adf-agent-12345678')).toBe(true)
    expect(errorLog).toHaveBeenCalledWith(expect.stringMatching(/\[Compute\] Package installation failed in adf-agent-12345678/))
    errorLog.mockRestore()

    const rows = await service.listContainers()
    expect(rows).toEqual([expect.objectContaining({
      name: 'adf-agent-12345678',
      state: 'failed',
      running: false,
      managed: true,
      scope: 'dedicated',
      agentId: 'agent-1',
      agentName: 'Agent',
      error: expect.stringContaining('not valid yet'),
    })])

    // Remove on the failed row clears it even though no container exists.
    await expect(service.destroyContainer('adf-agent-12345678')).resolves.toBe(true)
    await expect(service.listContainers()).resolves.toEqual([])
  })

  it('rebuildContainer recreates a dedicated container from its labels right away', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    const exec0 = vi.fn(async (_bin: string, args: string[]) => {
      if (args[0] === 'inspect' && args[3] === '{{json .Config.Labels}}') {
        return {
          code: 0,
          stdout: JSON.stringify({ 'io.adf.managed': 'true', 'io.adf.kind': 'agent', 'io.adf.agent-id': 'agent-1', 'io.adf.agent-name': 'Research Desk' }),
          stderr: '',
          timedOut: false,
        }
      }
      if (args[0] === 'inspect') return { code: 0, stdout: 'true', stderr: '', timedOut: false }
      return { code: 0, stdout: '', stderr: '', timedOut: false }
    })
    ;(service as any).exec0 = exec0
    vi.spyOn(service, 'findPodman').mockResolvedValue('/usr/bin/podman')
    const ensureIsolated = vi.spyOn(service, 'ensureIsolatedRunning').mockResolvedValue(undefined)

    await expect(service.rebuildContainer('adf-research-desk-12345678')).resolves.toEqual({ recreated: true })
    expect(exec0.mock.calls.some(([, args]) => args[0] === 'rm' && args[1] === '-f' && args[2] === 'adf-research-desk-12345678')).toBe(true)
    expect(ensureIsolated).toHaveBeenCalledWith('Research Desk', 'agent-1', [], undefined, false)
  })

  it('rebuildContainer only removes a legacy container whose owner is unknown', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    const exec0 = vi.fn(async (_bin: string, args: string[]) => {
      if (args[0] === 'inspect' && args[3] === '{{json .Config.Labels}}') return { code: 0, stdout: 'null', stderr: '', timedOut: false }
      if (args[0] === 'inspect') return { code: 0, stdout: '', stderr: '', timedOut: false }
      return { code: 0, stdout: '', stderr: '', timedOut: false }
    })
    ;(service as any).exec0 = exec0
    vi.spyOn(service, 'findPodman').mockResolvedValue('/usr/bin/podman')
    const ensureIsolated = vi.spyOn(service, 'ensureIsolatedRunning').mockResolvedValue(undefined)

    await expect(service.rebuildContainer('adf-old-12345678')).resolves.toEqual({ recreated: false })
    expect(exec0.mock.calls.some(([, args]) => args[0] === 'rm' && args[1] === '-f')).toBe(true)
    expect(ensureIsolated).not.toHaveBeenCalled()
  })

  it('walks a fresh container through provisioning to ready and tells listeners', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    const exec0 = vi.fn(async (_bin: string, args: string[]) => {
      if (args[0] === 'container' && args[1] === 'inspect') return { code: 1, stdout: '', stderr: 'no such container', timedOut: false }
      return { code: 0, stdout: '', stderr: '', timedOut: false }
    })
    ;(service as any).exec0 = exec0
    ;(service as any).syncMachineClock = vi.fn().mockResolvedValue(undefined)
    ;(service as any).getBrowserRuntimeCompatibility = vi.fn().mockResolvedValue({})
    ;(service as any).ensureBrowserCompatibility = vi.fn().mockResolvedValue(undefined)
    ;(service as any).allocateNovncPort = vi.fn().mockResolvedValue(36080)
    const phases: string[] = []
    const firstPhase = new Promise<void>((resolve) => {
      service.on('container-phase', (e) => { phases.push(e.phase); expect(e.agentId).toBe('agent-1'); resolve() })
    })

    const pending = (service as any).ensureContainerRunning('/usr/bin/podman', 'adf-agent-12345678', { kind: 'agent', agentId: 'agent-1', agentName: 'Agent', browser: false })
    // In flight: once the create has been announced, the phase answers from memory.
    await firstPhase
    await expect(service.containerPhase('adf-agent-12345678')).resolves.toMatchObject({ phase: 'provisioning' })
    await pending
    await expect(service.containerPhase('adf-agent-12345678')).resolves.toEqual({ phase: 'ready', detail: undefined })
    expect(phases[0]).toBe('provisioning')
    expect(phases[phases.length - 1]).toBe('ready')
  })

  it('reports failed after a provisioning failure and stopped after a stop', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    const exec0 = vi.fn(async (_bin: string, args: string[]) => {
      if (args[0] === 'container' && args[1] === 'inspect') return { code: 1, stdout: '', stderr: 'no such container', timedOut: false }
      if (args[0] === 'exec' && args.some(arg => arg.includes('apt-get'))) return { code: 1, stdout: '', stderr: 'E: Unable to fetch some archives', timedOut: false }
      if (args[0] === 'inspect') return { code: 0, stdout: JSON.stringify({ 'io.adf.managed': 'true' }), stderr: '', timedOut: false }
      return { code: 0, stdout: '', stderr: '', timedOut: false }
    })
    ;(service as any).exec0 = exec0
    vi.spyOn(service, 'findPodman').mockResolvedValue('/usr/bin/podman')
    ;(service as any).syncMachineClock = vi.fn().mockResolvedValue(undefined)
    ;(service as any).getBrowserRuntimeCompatibility = vi.fn().mockResolvedValue({})
    ;(service as any).ensureBrowserCompatibility = vi.fn().mockResolvedValue(undefined)
    vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect((service as any).ensureContainerRunning('/usr/bin/podman', 'adf-mcp', { kind: 'shared' })).rejects.toThrow()
    await expect(service.containerPhase('adf-mcp')).resolves.toEqual({ phase: 'failed', detail: expect.stringContaining('Unable to fetch') })

    await service.stopContainer('adf-other-12345678')
    await expect(service.containerPhase('adf-other-12345678')).resolves.toEqual({ phase: 'stopped', detail: undefined })
    vi.mocked(console.error).mockRestore()
  })

  it('learns a container is gone from a dead-container exec', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    vi.spyOn(service, 'findPodman').mockResolvedValue('/usr/bin/podman')
    const name = 'adf-agent-12345678'
    const missing = { code: 1, stdout: '', stderr: `Error: no container with name or ID "${name}" found: no such container`, timedOut: false }
    ;(service as any).exec0 = vi.fn().mockResolvedValue(missing)
    ;(service as any).record(name).phase = { phase: 'ready' }
    const phaseChanged = vi.fn()
    service.on('container-phase', phaseChanged)

    await expect(service.execInContainer(name, '/workspace', 'true')).resolves.toEqual(missing)
    expect(phaseChanged).toHaveBeenCalledWith(expect.objectContaining({ containerName: name, phase: 'absent' }))
    await expect(service.containerPhase(name)).resolves.toEqual({ phase: 'absent' })
  })

  it('memoizes browserReady and clears the memo on failure', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    ;(service as any).requirePodman = vi.fn().mockResolvedValue('/usr/bin/podman')
    const verify = vi.fn()
      .mockRejectedValueOnce(new Error('probe failed'))
      .mockResolvedValue(undefined)
    ;(service as any).verifyBrowserRuntime = verify
    ;(service as any).ensureBrowserStack = vi.fn().mockResolvedValue(undefined)

    await expect(service.browserReady('adf-agent-12345678')).rejects.toThrow('probe failed')
    await expect(service.browserReady('adf-agent-12345678')).resolves.toBeUndefined()
    // Now memoized — a third call reuses the resolved promise
    await service.browserReady('adf-agent-12345678')
    expect(verify).toHaveBeenCalledTimes(2)
  })
})
