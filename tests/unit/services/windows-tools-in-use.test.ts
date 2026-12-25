// Services start the tools of Windows by their full path (windowsTool), as on a PC without podman, docker or bash.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ started: [] as string[] }))
vi.mock('child_process', async (original) => {
  const actual = await original<typeof import('child_process')>()
  const missing = (command: string) => { h.started.push(command); return Object.assign(new Error('not found'), { code: 1 }) }
  const mocked = {
    ...actual,
    execFile: (command: string, _args: string[], _opts: unknown, done: (error: Error, stdout: string, stderr: string) => void) => done(missing(command), '', ''),
    execFileSync: (command: string) => { throw missing(command) },
    spawn: (command: string) => { throw missing(command) },
  }
  return { ...mocked, default: mocked }
})
vi.mock('os', async (original) => {
  const actual = await original<typeof import('os')>()
  return { ...actual, default: { ...actual, platform: () => 'win32' }, platform: () => 'win32' }
})
vi.mock('fs', async (original) => {
  const actual = await original<typeof import('fs')>()
  const existsSync = (path: string) => !/bash\.exe$/.test(path) && (/System32/.test(path) || actual.existsSync(path))
  return { ...actual, default: { ...actual, existsSync }, existsSync }
})

import { checkPodmanAvailability } from '../../../src/main/services/podman-bootstrap'
import { ExternalExecutionService } from '../../../src/main/services/external-execution.service'
import { __resetHostExecCacheForTests, resolveHostShell } from '../../../src/main/services/host-exec.service'
import { runMcpAuthPreflight } from '../../../src/main/services/mcp-auth-preflight'
import { windowsTool } from '../../../src/main/utils/windows-tool'

const realPlatform = process.platform
beforeEach(() => {
  h.started.length = 0
  Object.defineProperty(process, 'platform', { value: 'win32' })
  for (const name of ['ComSpec', 'comspec', 'COMSPEC']) vi.stubEnv(name, undefined)
})
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform })
  vi.unstubAllEnvs()
  __resetHostExecCacheForTests()
})

it('podman setup', async () => {
  expect((await checkPodmanAvailability()).available).toBe(false)
  expect(h.started).toEqual(expect.arrayContaining([windowsTool('where'), windowsTool('wsl')]))
  expect(h.started.filter((command) => !/[\\/]/.test(command))).toEqual([])
})

it('execution target', async () => {
  await new ExternalExecutionService().probe({ id: 't', name: 'T', kind: 'local-container', engine: 'docker', containerRef: 'c', workdir: '/w' }).catch(() => undefined)
  expect(h.started[0]).toBe(windowsTool('where'))
})

it('host shell', () => {
  __resetHostExecCacheForTests()
  expect(resolveHostShell().path).toBe(windowsTool('powershell'))
  expect(new Set(h.started)).toEqual(new Set([windowsTool('where')]))
})

it('MCP sign-in through a .cmd file', async () => {
  await runMcpAuthPreflight({ name: 's', transport: 'stdio', command: 'C:\\tools\\sign-in.cmd' }, {}, { openUrl: () => {}, log: () => {} }).catch(() => undefined)
  expect(h.started).toEqual([windowsTool('cmd')])
})
