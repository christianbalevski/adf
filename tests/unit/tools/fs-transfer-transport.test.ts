/** fs_transfer through the real transport, with a local process in place of docker and ssh. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { listForCopy, packTar, unpackTar } from '../../../src/main/services/copy-archive'
import { FsTransferTool } from '../../../src/main/tools/built-in/fs-transfer.tool'
import type { ComputeCapabilities } from '../../../src/main/tools/built-in/compute-target'
import type { AdfWorkspace } from '../../../src/main/adf/adf-workspace'

const FAKE = resolve('tests/fixtures/fake-copy-target.mjs')
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>()
  return {
    ...real,
    spawn: (command: string, args: string[], options: object) => real.spawn(process.execPath, [FAKE, command, ...args], options),
    execFile: (command: string, args: string[], options: object, callback: () => void) => command === 'taskkill'
      ? real.execFile(command, args, options, callback)
      : real.execFile(process.execPath, [FAKE, command, ...args], options, callback),
  }
})

let dir: string
let files: Record<string, string>
const at = (name: string): string => join(dir, name)
const fake = (behaviour: object) => { process.env.FAKE_COPY = JSON.stringify({ log: at('log'), id: 'a'.repeat(64), ...behaviour }) }
const calls = (): string[] => readFileSync(at('log'), 'utf8')
  .trim().split('\n').map((line) => (JSON.parse(line) as { program: string; args: string[] })).map(({ program, args }) => [program, ...args].join(' '))

const workspace = {
  readFileBuffer: (path: string) => files[path] === undefined ? null : Buffer.from(files[path]),
  listFilePage: (prefix: string) => ({ files: Object.keys(files).filter((path) => path.startsWith(prefix)).map((path) => ({ path })) }),
  writeFileBuffer: (path: string, data: Buffer) => { files[path] = data.toString() },
  getMimeType: () => 'text/plain',
  getFileProtection: () => 'none',
} as unknown as AdfWorkspace

const caps = (restricted: boolean): ComputeCapabilities => ({
  hasIsolated: false, hasShared: false, hasHost: false, agentId: 'agent-1', allowedTargets: ['web', 'lab'],
  externalTargets: {
    web: { id: 'web', name: 'web', kind: 'local-container', engine: 'docker', containerRef: 'web', workdir: '/app' },
    lab: { id: 'lab', name: 'lab', kind: 'remote-server', engine: 'ssh', connection: 'lab', workdir: '/srv' },
  },
  computeExec: { enabled: true, restricted },
})

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'adf-transport-'))
  files = { 'd/a.txt': 'A', 'd/sub/b.txt': 'B' }
})
afterEach(() => {
  delete process.env.FAKE_COPY
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

it('sends a folder to a container after one approval', async () => {
  fake({ receive: at('received.tar') })
  const tool = new FsTransferTool(null, caps(true))
  const input = { from: 'vfs', to: 'web', path: 'd', save_as: 'out' }
  const asked = await tool.execute(input, workspace)
  expect(asked.protection).toBeDefined()
  expect(existsSync(at('log'))).toBe(false)
  const result = await tool.execute({ ...input, _protection_override: asked.protection!.request }, workspace)
  expect(result).toEqual({ isError: false, content: JSON.stringify({ from: 'vfs', to: 'web', path: 'd', dest_path: 'out' }) })
  expect(calls().at(-1)).toBe(`docker cp - ${'a'.repeat(64)}:/app/out`)
  const data = readFileSync(at('received.tar'))
  await unpackTar((async function* () { yield data })(), at('received'), false)
  expect(readFileSync(at('received/sub/b.txt'), 'utf8')).toBe('B')
})

it('copies from an SSH server into the agent files', async () => {
  mkdirSync(at('src'))
  writeFileSync(at('src/x.txt'), 'X')
  const parts: Buffer[] = []
  for await (const part of packTar((await listForCopy(at('src'), 'src')).items.map((i) => (i.name === 'src' ? i : { ...i, name: `src/${i.name}` })))) parts.push(part)
  writeFileSync(at('sent.tar'), Buffer.concat(parts))
  fake({ send: at('sent.tar') })
  const result = await new FsTransferTool(null, caps(false)).execute({ from: 'lab', to: 'vfs', path: 'src', save_as: 'in' }, workspace)
  expect(result.isError).toBe(false)
  expect(files['in/x.txt']).toBe('X')
  expect(calls().at(-1)).toContain('ssh ')
})

it('reports a failure of the program without local paths', async () => {
  fake({ stderr: 'no space left on device', code: 1 })
  const result = await new FsTransferTool(null, caps(false)).execute({ from: 'vfs', to: 'web', path: 'd' }, workspace)
  expect(result.isError).toBe(true)
  expect(result.content).toMatch(/^fs_transfer error: ./)
  expect(result.content).not.toContain(tmpdir())
})
