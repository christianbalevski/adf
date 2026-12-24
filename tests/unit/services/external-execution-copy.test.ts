import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { listForCopy, packTar, unpackTar } from '../../../src/main/services/copy-archive'
import { publicReason, runCopyProcess, sshFailure } from '../../../src/main/services/copy-process'
import { ExternalExecutionService, sshArgs } from '../../../src/main/services/external-execution.service'
import type { ExecutionTarget } from '../../../src/shared/types/compute.types'

const FAKE = resolve('tests/fixtures/fake-copy-target.mjs')

// Every program the service starts becomes a local child process that plays its part.
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>()
  return {
    ...real,
    spawn: (command: string, args: string[], options: object) =>
      command === 'adf-no-such-program' ? real.spawn(command, args, options) : real.spawn(process.execPath, [FAKE, command, ...args], options),
    execFile: (command: string, args: string[], options: object, callback: () => void) =>
      // killTree runs the real taskkill on Windows.
      command === 'taskkill'
        ? real.execFile(command, args, options, callback)
        : real.execFile(process.execPath, [FAKE, command, ...args], options, callback),
  }
})

const ID = 'a'.repeat(64)
const docker: ExecutionTarget = { id: 'd', name: 'D', kind: 'local-container', engine: 'docker', containerRef: 'tools', workdir: '/work dir' }
const podman: ExecutionTarget = { ...docker, engine: 'podman', kind: 'remote-container', connection: 'lab' }
const ssh: ExecutionTarget = { id: 's', name: 'S', kind: 'remote-server', engine: 'ssh', connection: 'lab', workdir: '/work dir' }
const NASTY = `it's "q" $(touch x)\`y\`;\n-rf *`

let dir: string
let service: ExternalExecutionService
let log: string
const at = (name: string): string => join(dir, name)
function fake(behaviour: object): void {
  process.env.FAKE_COPY = JSON.stringify({ log, id: ID, ...behaviour })
}
const calls = (): Array<{ program: string; args: string[]; pid: number }> =>
  readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
const lastArgs = (): string[] => calls().at(-1)!.args

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'adf-ext-copy-'))
  log = at('log')
  service = new ExternalExecutionService()
  mkdirSync(at('src/sub'), { recursive: true })
  writeFileSync(at('src/sub/a.txt'), 'hello')
  writeFileSync(at('file'), 'one file')
})
afterEach(() => {
  delete process.env.FAKE_COPY
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

/** Writes what the target would send for `hostPath` under `name`. */
async function archiveOf(hostPath: string, name: string): Promise<string> {
  const { items } = await listForCopy(hostPath, name)
  const parts: Buffer[] = []
  for await (const part of packTar(items.map((i) => (i.name === name ? i : { ...i, name: `${name}/${i.name}` })))) parts.push(part)
  writeFileSync(at('sent.tar'), Buffer.concat(parts))
  return at('sent.tar')
}
async function received(): Promise<string> {
  const data = readFileSync(at('received.tar'))
  await unpackTar((async function* () { yield data })(), at('received'), false)
  return at('received')
}

describe('container copies', () => {
  it('sends a directory to the pinned container', async () => {
    fake({ receive: at('received.tar') })
    await service.copyTo(docker, at('src'), 'out/-dir')
    const [mkdir, cp] = calls().slice(-2)
    expect(mkdir.args).toEqual(['exec', '-w', '/work dir', ID, 'mkdir', '-p', '--', '/work dir/out/-dir'])
    expect(cp).toMatchObject({ program: 'docker', args: ['cp', '-', `${ID}:/work dir/out/-dir`] })
    expect(readFileSync(join(await received(), 'sub/a.txt'), 'utf8')).toBe('hello')
  })

  it('sends a file under its new name through a saved connection', async () => {
    fake({ receive: at('received.tar') })
    await service.copyTo(podman, at('file'), `new/${NASTY.replaceAll('/', '')}`)
    const [mkdir, cp] = calls().slice(-2)
    expect(mkdir.args).toEqual(['--connection', 'lab', 'exec', '-w', '/work dir', ID, 'mkdir', '-p', '--', '/work dir/new'])
    expect(cp.args).toEqual(['--connection', 'lab', 'cp', '-', `${ID}:/work dir/new`])
    expect(readFileSync(at('received.tar')).toString('utf8', 0, 100)).toContain(NASTY)
  })

  it('finishes an empty directory without an archive', async () => {
    fake({})
    mkdirSync(at('empty'))
    await service.copyTo(docker, at('empty'), 'e')
    expect(lastArgs()).toContain('mkdir')
  })

  it('reads a file, a directory and the working directory itself', async () => {
    fake({ send: await archiveOf(at('file'), 'f') })
    await service.copyFrom({ ...docker, kind: 'remote-container', connection: 'ctx' }, `in/${NASTY}`, at('one'))
    expect(lastArgs()).toEqual(['--context', 'ctx', 'cp', `${ID}:/work dir/in/${NASTY}`, '-'])
    expect(readFileSync(at('one'), 'utf8')).toBe('one file')

    fake({ send: await archiveOf(at('src'), 'src') })
    await service.copyFrom(docker, 'src/', at('two'))
    expect(lastArgs()).toEqual(['cp', `${ID}:/work dir/src`, '-'])
    expect(readFileSync(at('two/sub/a.txt'), 'utf8')).toBe('hello')

    await service.copyFrom(docker, '.', at('three'))
    expect(lastArgs()).toEqual(['cp', `${ID}:/work dir/.`, '-'])
    expect(readFileSync(at('three/src/sub/a.txt'), 'utf8')).toBe('hello')
  })

  it('uses the tar in the container when Podman on Windows has no "-"', async () => {
    fake({ noDash: true, receive: at('received.tar') })
    await service.copyTo(podman, at('src'), 'out')
    expect(lastArgs()).toEqual(['--connection', 'lab', 'exec', '-i', ID, 'tar', '-xf', '-', '-C', '/work dir/out'])
    expect(readFileSync(join(await received(), 'sub/a.txt'), 'utf8')).toBe('hello')

    fake({ noDash: true, send: await archiveOf(at('src'), './-x') })
    await service.copyFrom(podman, 'in/-x', at('back'))
    expect(lastArgs()).toEqual(['--connection', 'lab', 'exec', ID, 'tar', '-cf', '-', '-C', '/work dir/in', './-x'])
    expect(readFileSync(at('back/sub/a.txt'), 'utf8')).toBe('hello')
  })

  it('stops when the container is stopped, replaced or refuses the folder', async () => {
    fake({ running: false })
    await expect(service.copyTo(docker, at('src'), 'x')).rejects.toThrow('is not running')
    fake({})
    await expect(service.copyTo({ ...docker, expectedContainerId: 'b'.repeat(12) } as ExecutionTarget, at('src'), 'x')).rejects.toThrow('different container')
    fake({ mkdirError: 'mkdir: Permission denied' })
    await expect(service.copyTo(docker, at('src'), 'x')).rejects.toThrow('The copy failed: mkdir: Permission denied')
    expect(calls().some((c) => c.args.includes('cp'))).toBe(false)
  })

  it('hides connection details in engine errors', async () => {
    fake({ inspectError: 'unable to connect to ssh://core:pw@10.0.0.9:22/run/podman.sock: refused' })
    const error = String(await service.copyFrom(podman, 'x', at('back')).catch((e: Error) => e))
    expect(error).toContain('unable to connect to <connection>')
    expect(error).not.toMatch(/core|pw|10\.0/)
  })
})

describe('ssh copies', () => {
  it('uses the exec options, and leaves stdin open only to send', async () => {
    fake({ receive: at('received.tar') })
    await service.copyTo(ssh, at('src'), 'out')
    const sent = lastArgs()
    expect(sent).not.toContain('-n')
    expect(sent.slice(0, -1)).toEqual(sshArgs(ssh, '').filter((a) => a !== '-n').slice(0, -1))
    expect(readFileSync(join(await received(), 'sub/a.txt'), 'utf8')).toBe('hello')

    fake({ send: await archiveOf(at('src'), './out') })
    await service.copyFrom(ssh, 'out', at('back'))
    expect(lastArgs().slice(0, -1)).toEqual(sshArgs(ssh, '').slice(0, -1))
    expect(readFileSync(at('back/sub/a.txt'), 'utf8')).toBe('hello')
  })

  it('reports what it leaves out in both directions', async () => {
    symlinkSync(at('src/sub'), at('src/link'), 'junction')
    fake({ receive: at('received.tar') })
    const left = { skipped: ['link'], skippedCount: 1 }
    expect(await service.copyTo(ssh, at('src'), 'out')).toEqual(left)
    expect(await service.copyTo(docker, at('src'), 'out')).toEqual(left)
    expect(await service.copyTo(ssh, at('file'), 'f')).toEqual({ skipped: [], skippedCount: 0 })

    // Tar succeeds without its sockets and says so only on stderr.
    fake({ send: await archiveOf(at('src'), './in'), stderr: 'Welcome\ntar: ./in/run/a: b.sock: socket ignored\n' })
    expect(await service.copyFrom(ssh, 'in', at('back'))).toEqual({ skipped: ['run/a: b.sock'], skippedCount: 1 })
  })

  it('returns binary data over 2 MiB unchanged', async () => {
    const data = Buffer.alloc(5 * 1024 * 1024 + 7).map((_, i) => (i * 7) % 256)
    writeFileSync(at('big'), data)
    fake({ send: await archiveOf(at('big'), 'big') })
    await service.copyFrom(ssh, 'big', at('back'))
    expect(readFileSync(at('back')).equals(data)).toBe(true)
    fake({ receive: at('received.tar') })
    await service.copyTo(ssh, at('big'), 'big')
    expect(readFileSync(join(await received(), 'big')).equals(data)).toBe(true)
  })

  it('reports a remote failure and leaves nothing behind', async () => {
    fake({ send: await archiveOf(at('src'), 'src'), code: 2, stderr: 'tar: ./src/secret: Cannot open: Permission denied\n' })
    await expect(service.copyFrom(ssh, 'src', at('back'))).rejects.toThrow('Cannot open: Permission denied')
    expect(existsSync(at('back'))).toBe(false)

    fake({ code: 2, stderr: 'tar: ./nope: No such file or directory' })
    await expect(service.copyFrom(ssh, 'nope', at('back'))).rejects.toThrow('./nope: No such file')

    // More data than any pipe holds, to a remote that never reads it.
    writeFileSync(at('big'), Buffer.alloc(4 * 1024 * 1024))
    await expect(service.copyTo(ssh, at('big'), 'big')).rejects.toThrow('./nope: No such file')
    fake({})
    await expect(service.copyTo(ssh, at('big'), 'big')).rejects.toThrow('stopped reading')
  })

  it('reports its own connection failures without host, user or key paths', async () => {
    fake({ code: 255, stderr: 'admin@db.internal: Permission denied (publickey).' })
    await expect(service.copyTo(ssh, at('src'), 'x')).rejects.toThrow(/^The copy failed: the SSH server refused the sign-in$/)
    expect(sshFailure('Host key verification failed.')).toContain('host key')
    expect(sshFailure('something about 10.1.2.3')).toBe('the SSH connection failed')
  })

  it('refuses a cut-off or hostile stream', async () => {
    writeFileSync(at('cut.tar'), readFileSync(await archiveOf(at('src'), 'src')).subarray(0, 700))
    fake({ send: at('cut.tar') })
    await expect(service.copyFrom(ssh, 'src', at('back'))).rejects.toThrow('ended before the archive was complete')
    fake({ send: await archiveOf(at('src'), '..') })
    await expect(service.copyFrom(ssh, 'src', at('back'))).rejects.toThrow('cannot be stored safely')
    expect(existsSync(at('back'))).toBe(false)
  })

  const sh = spawnSync('sh', ['-c', 'command -v tar']).status === 0
  it.skipIf(!sh)('works with a real shell and tar, whatever the names are', async () => {
    const real = spawnSync('sh', ['-c', 'cd "$1" && pwd', 'sh', dir.replaceAll('\\', '/')]).stdout.toString().trim()
    mkdirSync(at("it's $(work)"))
    const target = { ...ssh, workdir: `${real}/it's $(work)` }
    fake({ shell: true })
    writeFileSync(at('src/ünï 日本.txt'), 'names')
    mkdirSync(at('src/empty'))
    mkdirSync(at(`src/${'deep-directory/'.repeat(8)}`), { recursive: true })
    writeFileSync(at(`src/${'deep-directory/'.repeat(8)}f`), 'deep')

    linkSync(at('src/sub/a.txt'), at('src/hard'))
    await service.copyTo(target, at('src'), `-p/${NASTY}`)
    await service.copyTo(target, at('file'), `-p/${NASTY}/-file $HOME`)
    await service.copyTo(target, at('src'), `-p/${NASTY}`)
    await service.copyFrom(target, `-p/${NASTY}`, at('back'))
    expect(readdirSync(at('back')).sort()).toEqual([...readdirSync(at('src')), '-file $HOME'].sort())
    expect(readFileSync(at('back/ünï 日本.txt'), 'utf8')).toBe('names')
    expect(readFileSync(at(`back/${'deep-directory/'.repeat(8)}f`), 'utf8')).toBe('deep')

    await service.copyFrom(target, `-p/${NASTY}/-file $HOME`, at('one'))
    expect(readFileSync(at('one'), 'utf8')).toBe('one file')
    await expect(service.copyFrom(target, 'missing', at('none'))).rejects.toThrow('missing')
    expect(existsSync(at('none'))).toBe(false)

    // The original tree still has its hard link, which tar sends as a link.
    const here = { ...ssh, workdir: real }
    expect(await service.copyFrom(here, 'src', at('linked'))).toEqual({ skipped: [], skippedCount: 0 })
    expect(readFileSync(at('linked/hard'), 'utf8')).toBe('hello')
    expect(readFileSync(at('linked/sub/a.txt'), 'utf8')).toBe('hello')
    expect(readdirSync(at("it's $(work)"))).toEqual(['-p'])
  })
})

describe('stopping a copy', () => {
  const alive = (pid: number): boolean => {
    try { process.kill(pid, 0); return true } catch { return false }
  }
  async function hung(): Promise<number> {
    await vi.waitFor(() => { expect(calls().at(-1)!.program).toMatch(/ssh|docker/) }, 10_000)
    return calls().at(-1)!.pid
  }

  it.each(['copyTo', 'copyFrom'] as const)('kills the child when %s is aborted', async (method) => {
    fake({ hang: true })
    const stop = new AbortController()
    const copy = method === 'copyTo'
      ? service.copyTo(ssh, at('src'), 'x', { signal: stop.signal })
      : service.copyFrom(ssh, 'x', at('back'), { signal: stop.signal })
    const rejected = expect(copy).rejects.toThrow('The copy was cancelled.')
    const pid = await hung()
    stop.abort()
    await rejected
    await vi.waitFor(() => { expect(alive(pid)).toBe(false) }, 10_000)
    expect(existsSync(at('back'))).toBe(false)
  })

  it('kills the child at the timeout', async () => {
    fake({ hang: true })
    await expect(service.copyFrom(ssh, 'x', at('back'), { timeoutMs: 1500 })).rejects.toThrow('timed out after 1.5 s')
    const { pid } = calls().at(-1)!
    await vi.waitFor(() => { expect(alive(pid)).toBe(false) }, 10_000)
  })

  it('starts nothing for a signal that is already aborted', async () => {
    fake({})
    await expect(service.copyTo(docker, at('src'), 'x', { signal: AbortSignal.abort() })).rejects.toThrow('cancelled')
    expect(existsSync(log)).toBe(false)
  })
})

describe('copy input', () => {
  it('says when the program is not installed', async () => {
    const { signal } = new AbortController()
    const input = packTar((await listForCopy(at('src'), '')).items)
    await expect(runCopyProcess('adf-no-such-program', [], signal, { input })).rejects.toThrow('adf-no-such-program could not be started (ENOENT)')
    await expect(runCopyProcess('adf-no-such-program', [], signal, { output: (s) => unpackTar(s, at('back'), true) })).rejects.toThrow('(ENOENT)')
  })

  it.each(['', '/etc', '..', 'a/../../b', 'a/..', 'a\0b', '..\\x'])('refuses the path %j before it starts anything', async (path) => {
    fake({})
    await expect(service.copyTo(ssh, at('src'), path)).rejects.toThrow('must be relative')
    await expect(service.copyFrom(docker, path, at('back'))).rejects.toThrow('must be relative')
    expect(existsSync(log)).toBe(false)
  })

  it('refuses a file without a destination name and a missing source', async () => {
    fake({})
    await expect(service.copyTo(ssh, at('file'), '.')).rejects.toThrow('needs a destination file name')
    const error = String(await service.copyTo(ssh, at('missing'), 'x').catch((e: Error) => e))
    expect(error).toContain('ENOENT')
    expect(error).not.toContain('adf-ext-copy')
  })

  it('removes local paths and addresses from messages', () => {
    const host = join(tmpdir(), 'adf-1', 'payload')
    const text = publicReason(`open ${JSON.stringify(host)}: denied; ${host}; ${join(tmpdir(), 'z')}; key ${join(homedir(), '.ssh/id')}; me@host.lan; tcp://u:p@h:1; dial tcp 10.0.0.1:22: refused\x1b[31m`, host)
    expect(text).toContain('<local copy>')
    expect(text).not.toContain(homedir())
    expect(text).not.toMatch(/adf-1|me@|u:p|10\.0|\p{Cc}/u)
  })
})
