import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync, type ChildProcess } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { listForCopy, packTar, unpackTar } from '../../../src/main/services/copy-archive'
import { failureReason, specialFilesLeftOut, sshFailure } from '../../../src/main/services/copy-errors'
import { runCopyProcess } from '../../../src/main/services/copy-process'
import { killTree, trackChild } from '../../../src/main/utils/child-registry'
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
      command.endsWith('\\taskkill.exe')
        ? real.execFile(command, args, options, callback)
        : real.execFile(process.execPath, [FAKE, command, ...args], options, callback),
  }
})

vi.mock('../../../src/main/utils/child-registry', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/main/utils/child-registry')>()
  return { ...real, killTree: vi.fn(real.killTree), trackChild: vi.fn(real.trackChild) }
})

// Each test starts several processes, which takes long only on a busy computer.
vi.setConfig({ testTimeout: 60_000 })
const PATIENCE = { timeout: 30_000, interval: 20 }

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
  vi.mocked(killTree).mockClear()
  vi.mocked(trackChild).mockClear()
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
  const { files } = await listForCopy(hostPath, name)
  const parts: Buffer[] = []
  for await (const part of packTar(files.map((i) => (i.name === name ? i : { ...i, name: `${name}/${i.name}` })))) parts.push(part)
  writeFileSync(at('sent.tar'), Buffer.concat(parts))
  return at('sent.tar')
}
async function received(): Promise<string> {
  const all = readFileSync(at('received.tar'))
  // Over ssh, the archive follows the preparation, which ends with a dot on its own line.
  const data = all.toString('latin1', 0, 2) === 'd ' ? all.subarray(all.indexOf('\n.\n') + 3) : all
  await unpackTar((async function* () { yield data })(), at('received'), false)
  return at('received')
}

describe('container copies', () => {
  it('sends a directory to the pinned container', async () => {
    fake({ receive: at('received.tar') })
    await service.copyTo(docker, at('src'), 'out/-dir')
    const [prepare, cp] = calls().slice(-2)
    expect(prepare.args.slice(0, -1)).toEqual(['exec', '-i', '-w', '/work dir', ID, 'sh', '-c'])
    expect(cp).toMatchObject({ program: 'docker', args: ['cp', '-', `${ID}:/work dir/out/-dir`] })
    expect(readFileSync(join(await received(), 'sub/a.txt'), 'utf8')).toBe('hello')
  })

  it('sends a file under its new name through a saved connection', async () => {
    fake({ receive: at('received.tar') })
    await service.copyTo(podman, at('file'), `new/${NASTY.replaceAll('/', '')}`)
    const [prepare, cp] = calls().slice(-2)
    expect(prepare.args.slice(0, -1)).toEqual(['--connection', 'lab', 'exec', '-i', '-w', '/work dir', ID, 'sh', '-c'])
    expect(cp.args).toEqual(['--connection', 'lab', 'cp', '-', `${ID}:/work dir/new`])
    expect(readFileSync(at('received.tar')).toString('utf8', 0, 100)).toContain(NASTY)
  })

  it('finishes an empty directory without an archive', async () => {
    fake({})
    mkdirSync(at('empty'))
    await service.copyTo(docker, at('empty'), 'e')
    expect(lastArgs().at(-2)).toBe('-c')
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

  it('keeps what the target sent when it is read only after the program ended', async () => {
    fake({ send: await archiveOf(at('src'), 'src') })
    const result = await runCopyProcess('docker', ['cp', 'x', '-'], new AbortController().signal, {
      output: async (stdout) => {
        const child = vi.mocked(trackChild).mock.results.at(-1)!.value as ChildProcess
        await vi.waitFor(() => expect(child.exitCode).toBe(0), PATIENCE)
        await unpackTar(stdout, at('late'), false)
      },
    })
    expect(result.code).toBe(0)
    expect(readFileSync(at('late/src/sub/a.txt'), 'utf8')).toBe('hello')
  })

  it('uses the tar in the container when Podman on Windows has no "-"', async () => {
    fake({ noDash: true, receive: at('received.tar') })
    await service.copyTo(podman, at('src'), 'out')
    expect(lastArgs()).toEqual(['--connection', 'lab', 'exec', '-i', '-e', 'LC_ALL=C', ID, 'tar', '-xf', '-', '-C', '/work dir/out'])
    expect(readFileSync(join(await received(), 'sub/a.txt'), 'utf8')).toBe('hello')

    fake({ noDash: true, send: await archiveOf(at('src'), './-x') })
    await service.copyFrom(podman, 'in/-x', at('back'))
    expect(lastArgs()).toEqual(['--connection', 'lab', 'exec', '-e', 'LC_ALL=C', ID, 'tar', '-cf', '-', '-C', '/work dir/in', './-x'])
    expect(readFileSync(at('back/sub/a.txt'), 'utf8')).toBe('hello')
  })

  it('refuses a path of the other kind before it copies anything', async () => {
    fake({ otherKind: 'x/$(y)' })
    for (const target of [docker, podman]) {
      await expect(service.copyTo(target, at('src'), 'x')).rejects.toThrow('The copy failed: "x/$(y)" exists on the target and is not of the same kind')
    }
    expect(calls().some((c) => c.args.includes('cp'))).toBe(false)
  })

  it('stops when the container is stopped, replaced or refuses the folder', async () => {
    fake({ running: false })
    await expect(service.copyTo(docker, at('src'), 'x')).rejects.toThrow('is not running')
    fake({})
    await expect(service.copyTo({ ...docker, expectedContainerId: 'b'.repeat(12) } as ExecutionTarget, at('src'), 'x')).rejects.toThrow('different container')
    fake({ mkdirError: 'mkdir: Permission denied' })
    await expect(service.copyTo(docker, at('src'), 'x')).rejects.toThrow('The copy failed: docker exited with code 1: mkdir: Permission denied')
    expect(calls().some((c) => c.args.includes('cp'))).toBe(false)
  })

  it('hides connection details in engine errors', async () => {
    fake({ inspectError: 'unable to connect to ssh://core:pw@10.0.0.9:22/run/podman.sock: refused' })
    const error = String(await service.copyFrom(podman, 'x', at('back')).catch((e: Error) => e))
    expect(error).toContain('podman is not reachable')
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
    fake({ send: await archiveOf(at('src'), './in'), stderr: 'Welcome\ntar: ./in/run/a: b\\303\\274.sock: socket ignored\n' })
    expect(await service.copyFrom(ssh, 'in', at('back'))).toEqual({ skipped: ['run/a: bü.sock'], skippedCount: 1 })
  })

  it('waits for a slow remote', async () => {
    const data = Buffer.alloc(3 * 1024 * 1024 + 1).map((_, i) => (i * 13) % 256)
    writeFileSync(at('big'), data)
    fake({ receive: at('received.tar'), slow: true })
    await service.copyTo(ssh, at('big'), 'big')
    expect(readFileSync(join(await received(), 'big')).equals(data)).toBe(true)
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
    await expect(service.copyFrom(ssh, 'nope', at('back'))).rejects.toThrow(/^The copy failed: there is no such file or directory on the target$/)

    // More data than any pipe holds, to a remote that never reads it.
    writeFileSync(at('big'), Buffer.alloc(4 * 1024 * 1024))
    await expect(service.copyTo(ssh, at('big'), 'big')).rejects.toThrow('./nope: No such file')
    fake({})
    await expect(service.copyTo(ssh, at('big'), 'big')).rejects.toThrow('stopped reading')
    await expect(service.copyTo(docker, at('big'), 'big')).rejects.toThrow('stopped reading')
    // A little input fits in the pipe, so only the missing confirmation shows it.
    await expect(service.copyTo(ssh, at('file'), 'f')).rejects.toThrow(/did not confirm|stopped reading/)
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

})

const has = (program: string): boolean => spawnSync('sh', ['-c', `command -v ${program}`], { windowsHide: true }).status === 0
// `sh` is dash on Debian and bash on macOS and in Git for Windows.
const shells = ['sh', 'dash'].filter((shell) => has('tar') && has(shell))
const remotes: Array<[string, ExecutionTarget, object]> = [
  ...shells.map((shell): [string, ExecutionTarget, object] => [`ssh with ${shell}`, ssh, { shell }]),
  ['docker', docker, { shell: 'sh' }],
  ['the tar of a container', podman, { shell: 'sh', noDash: true }],
]

// `cp` of the engines is played by tar here, which replaces more than they do.
describe.skipIf(shells.length === 0).each(remotes)('with a real shell and tar, %s', (_, remote, behaviour) => {
  let real: string
  const work = "it's $(work)"
  const inWork = (path: string): string => join(dir, work, path)
  let target: ExecutionTarget
  beforeEach(() => {
    real = spawnSync('sh', ['-c', 'cd "$1" && pwd', 'sh', dir.replaceAll('\\', '/')], { windowsHide: true }).stdout.toString().trim()
    mkdirSync(at(work))
    target = { ...remote, workdir: `${real}/${work}` }
    fake(behaviour)
  })

  it('copies whatever the names are', async () => {
    const deep = 'deep-directory/'.repeat(8)
    // The bytes 0x81 to 0x88 of the folder name mean something to dash itself.
    writeFileSync(at('src/ünï 日本.txt'), 'names')
    mkdirSync(at("src/-empty/$(x) 'ü' 100% ぁあぃいぅうぇえ"), { recursive: true })
    mkdirSync(at(`src/${deep}`), { recursive: true })
    writeFileSync(at(`src/${deep}f`), 'deep')
    linkSync(at('src/sub/a.txt'), at('src/hard'))

    // The names of the containers' own `cp` are tested above; its stand-in cannot take a newline.
    const out = remote.engine === 'ssh' ? `-p/${NASTY}` : `-p/it's "q" $(touch x);-rf`
    await service.copyTo(target, at('src'), out)
    await service.copyTo(target, at('file'), `${out}/-file $HOME`)
    await service.copyTo(target, at('src'), out)
    await service.copyFrom(target, out, at('back'))
    expect(readdirSync(at('back')).sort()).toEqual([...readdirSync(at('src')), '-file $HOME'].sort())
    expect(readFileSync(at('back/ünï 日本.txt'), 'utf8')).toBe('names')
    expect(readFileSync(at(`back/${deep}f`), 'utf8')).toBe('deep')
    expect(readdirSync(at("back/-empty/$(x) 'ü' 100% ぁあぃいぅうぇえ"))).toEqual([])

    await service.copyFrom(target, `${out}/-file $HOME`, at('one'))
    expect(readFileSync(at('one'), 'utf8')).toBe('one file')
    expect(readdirSync(at(work))).toEqual(['-p'])
  })

  it('never replaces a file by a folder or a folder by a file, and then writes nothing', async () => {
    const taken = /^The copy failed: "sub(\/a\.txt)?" exists on the target and is not of the same kind \(file or directory\)\.$/
    mkdirSync(inWork('file-there'))
    writeFileSync(inWork('file-there/sub'), 'precious')
    mkdirSync(inWork('folder-there/sub/a.txt'), { recursive: true })
    writeFileSync(at('src/0-first'), 'x')
    mkdirSync(at('src/00-first'))
    await expect(service.copyTo(target, at('src'), 'file-there')).rejects.toThrow(taken)
    await expect(service.copyTo(target, at('src'), 'folder-there')).rejects.toThrow(taken)

    // The same when the folder in the way is empty.
    rmSync(at('src/sub/a.txt'))
    await expect(service.copyTo(target, at('src'), 'file-there')).rejects.toThrow(taken)
    expect(readFileSync(inWork('file-there/sub'), 'utf8')).toBe('precious')
    expect(readdirSync(inWork('file-there'))).toEqual(['sub'])
    expect(readdirSync(inWork('folder-there'))).toEqual(['sub'])
    expect(readdirSync(inWork('folder-there/sub/a.txt'))).toEqual([])

    await expect(service.copyTo(target, at('file'), 'folder-there/sub')).rejects.toThrow('not of the same kind')
    await expect(service.copyTo(target, at('src'), 'file-there/sub')).rejects.toThrow('not of the same kind')
    await expect(service.copyTo(target, at('file'), 'file-there/sub/x')).rejects.toThrow('not of the same kind')
    expect(readFileSync(inWork('file-there/sub'), 'utf8')).toBe('precious')
  })

  it('says the same everywhere when the path does not exist', async () => {
    const missing = /^The copy failed: there is no such file or directory on the target$/
    await expect(service.copyFrom(target, 'missing', at('none'))).rejects.toThrow(missing)
    await expect(service.copyFrom(target, 'no/folder/x', at('none')))
      // The tar of macOS does not say why it cannot enter a folder.
      .rejects.toThrow(process.platform === 'darwin' ? /^The copy failed: (?:there is no such file or directory on the target|the folder does not exist on the target or may not be opened)$/ : missing)
    expect(existsSync(at('none'))).toBe(false)
  })

  it('copies hard links as files', async () => {
    linkSync(at('src/sub/a.txt'), at('src/hard'))
    expect(await service.copyFrom({ ...target, workdir: real }, 'src', at('linked'))).toEqual({ skipped: [], skippedCount: 0 })
    expect(readFileSync(at('linked/hard'), 'utf8')).toBe('hello')
    expect(readFileSync(at('linked/sub/a.txt'), 'utf8')).toBe('hello')
  })
})

it.skipIf(shells.length === 0)('prepares more folders than fit in one line', async () => {
  const work = spawnSync('sh', ['-c', 'cd "$1" && pwd', 'sh', dir.replaceAll('\\', '/')], { windowsHide: true }).stdout.toString().trim()
  mkdirSync(at('many'))
  for (let i = 0; i < 700; i++) mkdirSync(at(`many/-folder ${i} ${'ü'.repeat(20)}`))
  fake({ shell: 'sh' })
  await service.copyTo({ ...ssh, workdir: work }, at('many'), 'there')
  expect(readdirSync(at('there')).sort()).toEqual(readdirSync(at('many')).sort())
})

describe('stopping a copy', () => {
  const alive = (pid: number): boolean => {
    try { process.kill(pid, 0); return true } catch { return false }
  }
  /** The process of the last copy, whether or not it has begun to run its script. */
  const child = (): ChildProcess => vi.mocked(trackChild).mock.lastCall![0]
  const exited = async (): Promise<void> => {
    await vi.waitFor(() => { expect(child().exitCode ?? child().signalCode).not.toBeNull() }, PATIENCE)
  }

  it.each(['copyTo', 'copyFrom'] as const)('kills the child when %s is aborted', async (method) => {
    fake({ hang: true })
    const stop = new AbortController()
    const copy = method === 'copyTo'
      ? service.copyTo(ssh, at('src'), 'x', { signal: stop.signal })
      : service.copyFrom(ssh, 'x', at('back'), { signal: stop.signal })
    const rejected = expect(copy).rejects.toThrow('The copy was cancelled.')
    await vi.waitFor(() => { expect(calls().at(-1)!.program).toBe('ssh') }, PATIENCE)
    stop.abort()
    await rejected
    await exited()
    expect(existsSync(at('back'))).toBe(false)
  })

  it('kills the child at the timeout', async () => {
    fake({ hang: true })
    await expect(service.copyFrom(ssh, 'x', at('back'), { timeoutMs: 300 })).rejects.toThrow('timed out after 0.3 s')
    expect(killTree).toHaveBeenCalledTimes(1)
    await exited()
  })

  it('kills what the child started', async () => {
    fake({ grandchild: true })
    const stop = new AbortController()
    const rejected = expect(service.copyFrom(ssh, 'x', at('back'), { signal: stop.signal })).rejects.toThrow('cancelled')
    await vi.waitFor(() => { expect(calls().at(-1)!.program).toBe('grandchild') }, PATIENCE)
    const { pid } = calls().at(-1)!
    stop.abort()
    await rejected
    await exited()
    await vi.waitFor(() => { expect(alive(pid)).toBe(false) }, PATIENCE)
  })

  it('never kills by the process ID of a child that has exited', async () => {
    fake({ grandchild: 'orphan' })
    const stop = new AbortController()
    const rejected = expect(service.copyFrom(ssh, 'x', at('back'), { signal: stop.signal })).rejects.toThrow('cancelled')
    await vi.waitFor(() => { expect(calls().at(-1)!.program).toBe('grandchild') }, PATIENCE)
    await exited()
    stop.abort()
    await rejected
    expect(killTree).not.toHaveBeenCalled()
    process.kill(calls().at(-1)!.pid)
  })

  it('stops a stream that is still unpacking', async () => {
    writeFileSync(at('big'), Buffer.alloc(8 * 1024 * 1024))
    const sent = await archiveOf(at('big'), 'big')
    writeFileSync(sent, readFileSync(sent).subarray(0, 6 * 1024 * 1024))
    fake({ hang: true, send: sent })
    const stop = new AbortController()
    const rejected = expect(service.copyFrom(ssh, 'big', at('back'), { signal: stop.signal })).rejects.toThrow('cancelled')
    await vi.waitFor(() => { expect(existsSync(at('back'))).toBe(true) }, PATIENCE)
    stop.abort()
    await rejected
    expect(existsSync(at('back'))).toBe(false)
  })

  it.each(['inspect', 'prepare', 'copy'])('gives the plain reason when it stops during %s', async (hangAt) => {
    fake({ hangAt })
    const stop = new AbortController()
    const rejected = expect(service.copyTo(podman, at('src'), 'x', { signal: stop.signal })).rejects.toThrow(/^The copy was cancelled\.$/)
    const reached = { inspect: 'inspect', prepare: '-c', copy: 'cp' }[hangAt]!
    await vi.waitFor(() => { expect(lastArgs()).toContain(reached) }, PATIENCE)
    stop.abort()
    await rejected
    await expect(service.copyTo(podman, at('src'), 'x', { timeoutMs: 400 })).rejects.toThrow(/^The copy timed out after 0\.4 s\.$/)
  })

  it('closes the pipes after a success although a leftover process holds them', async () => {
    fake({ leftover: true, send: await archiveOf(at('file'), 'x') })
    await service.copyFrom(ssh, 'x', at('back'))
    const { pid } = calls().find((c) => c.program === 'leftover')!
    expect(alive(pid)).toBe(true)
    process.kill(pid)
    expect([child().stdout!.destroyed, child().stderr!.destroyed]).toEqual([true, true])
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
    const input = packTar((await listForCopy(at('src'), '')).files)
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

  it.each([
    'error during connect: Get "http://docker/v1": dial tcp: lookup host on 10.0.0.53:53: no such host',
    'error during connect: command [ssh -l core -- 10.0.0.9 docker system dial-stdio] has exited with exit status 255: stderr=ssh: connect to host 10.0.0.9',
    'read tcp 192.168.1.5:50122->10.0.0.9:2376: i/o timeout',
    'Cannot connect to Podman. Error: unable to connect to Podman socket: ssh: handshake failed: core@db.internal',
  ])('replaces the engine failure %j by a fixed sentence', (stderr) => {
    expect(failureReason('docker', 1, stderr)).toBe('docker is not reachable; check that it runs and that its saved connection works')
  })

  it.each([
    ['docker', 'Failed to initialize: unable to resolve docker endpoint: context "nope": context not found: open /home/me/.docker/contexts/meta/1/meta.json: no such file or directory', 'docker has no saved connection with the name in this target'],
    ['podman', 'Error: read cli flags: connection "nope" not found', 'podman has no saved connection with the name in this target'],
    ['docker', 'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: Get "http://%2Fvar%2Frun%2Fdocker.sock/v1": dial unix /var/run/docker.sock: connect: permission denied', 'the user of this computer may not use docker'],
    ['docker', 'permission denied while trying to connect to the docker API at unix:///var/run/docker.sock', 'the user of this computer may not use docker'],
    ['docker', 'Error response from daemon: Could not find the file /work/x in container tools', 'there is no such file or directory on the target'],
    ['docker', 'Error response from daemon: mkdir /work: permission denied', 'the target denied access'],
  ])('explains the %s failure %j', (engine, stderr, reason) => {
    expect(failureReason(engine, 1, stderr)).toBe(reason)
  })

  it('reads "not a directory" by direction', () => {
    const stderr = 'Error response from daemon: lstat /work/f/x: not a directory'
    expect(failureReason('docker', 1, stderr, { download: true })).toBe('there is no such file or directory on the target')
    expect(failureReason('docker', 1, stderr)).toContain('is not of the same kind')
  })

  it('does not guess why the tar of macOS cannot enter a folder', () => {
    const stderr = "tar: could not chdir to './no/folder'\n"
    expect(failureReason('ssh', 1, stderr, { download: true })).toBe('the folder does not exist on the target or may not be opened')
    expect(failureReason('ssh', 1, stderr, { download: true, started: true })).toContain('could not chdir to')
  })

  it('says that sh or tar is missing, also when Podman adds a connection error', () => {
    // Printed by Podman 5.8.2 with crun.
    const crun = 'Error: crun: executable file `sh` not found in $PATH: No such file or directory: OCI runtime attempted to invoke a command that was not found\n'
      + 'Error: read unixpacket @->/proc/self/fd/14/attach: read: connection reset by peer\n'
    const runc = 'OCI runtime exec failed: exec failed: unable to start container process: exec: "sh": executable file not found in $PATH: unknown'
    for (const stderr of [crun, runc]) expect(failureReason('podman', 127, stderr)).toBe('the container has no sh or tar program')
  })

  it('shows only messages of programs on the target, without addresses and users', () => {
    for (const text of ['odd thing on buildbox happened', 'Banner of buildbox', '/home/me/.ssh/config line 3: Bad option']) {
      expect(failureReason('docker', 7, text)).toBe('docker exited with code 7')
      expect(failureReason('ssh', 7, text)).toBe('ssh exited with code 7')
    }
    expect(failureReason('ssh', 2, 'Banner of buildbox\ntar: ./node_modules/a@1.0/x.js: Cannot open: Permission denied'))
      .toBe('ssh exited with code 2: tar: ./node_modules/a@1.0/x.js: Cannot open: Permission denied')
    expect(failureReason('ssh', 2, 'sh: me@lan tcp://u:p@h:1 10.0.0.1:22 [fe80::1%eth0]:22 odd'))
      .toBe('ssh exited with code 2: sh: <hidden> <hidden> <hidden> <hidden> odd')
    expect(failureReason('ssh', 2, 'tar: \u009b1m\u202e')).toContain('\\u202e')
  })

  // Work that grows with the square of the message takes minutes here.
  it('handles huge remote messages quickly', { timeout: 20_000 }, () => {
    const size = 2 * 1024 * 1024
    for (const unit of ['a', 'a.', 'a-', '-', ':', 'a://', 'a@', '.', 'tar: ', ': ', ' ', '\n', 'tar: socket: ', '/dev/', '1.', '\\303', '"', '\u202e']) {
      const text = unit.repeat(size / unit.length)
      for (const message of [text, `${text} `, `tar: ${text}`]) {
        for (const [program, code] of [['ssh', 255], ['ssh', 2], ['docker', 1]] as const) {
          expect(failureReason(program, code, message).length).toBeLessThan(5000)
        }
      }
      specialFilesLeftOut(`tar: ${text}`.slice(0, 256 * 1024))
    }
  })

  it('stays quick when the target sends a huge message', { timeout: 20_000 }, async () => {
    fake({ code: 2, stderr: 'a.', repeat: 1024 * 1024 })
    await expect(service.copyFrom(ssh, 'x', at('back'))).rejects.toThrow('ssh exited with code 2')
    fake({ mkdirError: 'a.'.repeat(5000) })
    await expect(service.copyTo(docker, at('src'), 'x')).rejects.toThrow('docker exited with code 1')
  })
})
