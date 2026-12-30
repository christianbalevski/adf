import { spawn } from 'node:child_process'
import { basename } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { killTree, trackChild } from '../utils/child-registry'
import { CopyError, IncompleteArchiveError } from './copy-errors'

const STDERR_TAIL = 256 * 1024
/** A process the child left behind can hold stderr open after the child exits. */
const STDERR_GRACE_MS = 250
const STDERR_ROUNDS = 4

export interface CopyProcessResult { code: number; stderr: string }

/**
 * Runs one child with byte streams: `input` goes to its stdin, `output` reads
 * its stdout. Kills the process tree and rejects on abort, on a failure of
 * either side, and only after both have released their files.
 */
export async function runCopyProcess(
  command: string, args: string[], signal: AbortSignal,
  streams: { input?: AsyncIterable<Buffer>; output?: (stdout: AsyncIterable<Buffer>) => Promise<void> },
): Promise<CopyProcessResult> {
  signal.throwIfAborted()
  const child = trackChild(spawn(command, args, {
    windowsHide: true,
    // POSIX: its own process group, so that killTree also reaches an SSH ProxyCommand.
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
  }))
  const stderr = new Tail(STDERR_TAIL)
  let chunks = 0
  child.stderr.on('data', (chunk: Buffer) => { stderr.add(chunk); chunks++ })
  const stderrEnd = new Promise<void>((resolve) => { child.stderr.once('close', resolve) })

  const exit = new Promise<number>((resolve, reject) => {
    child.once('error', (err: NodeJS.ErrnoException) => {
      reject(new CopyError(`${basename(command)} could not be started (${err.code ?? 'unknown error'}).`))
    })
    child.once('exit', (code) => resolve(code ?? 1))
  })
  const sent = streams.input ? feed(child.stdin, streams.input) : Promise.resolve(true)
  if (!streams.input) child.stdin.on('error', () => undefined).end()
  const received = receive(child.stdout, streams.output)

  let onAbort = (): void => undefined
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    const [code, complete, incomplete] = await Promise.race([Promise.all([exit, sent, received]), aborted])
    // On a busy computer the timer can fire before stderr was read, so quiet means that nothing arrived since.
    for (let seen = -1, round = 0; seen !== chunks && round < STDERR_ROUNDS; round++) {
      seen = chunks
      if (await settlesWithin(stderrEnd, STDERR_GRACE_MS)) break
    }
    if (code === 0 && incomplete) throw incomplete
    if (code === 0 && !complete) throw new CopyError('The target stopped reading before the copy was complete.')
    return { code, stderr: stderr.toString() }
  } catch (err) {
    // The system may give the process ID of an exited child to another process.
    if (child.exitCode === null && child.signalCode === null) killTree(child)
    child.stdin.destroy()
    child.stdout.destroy()
    await Promise.allSettled([sent, received])
    throw err
  } finally {
    signal.removeEventListener('abort', onAbort)
    // A process the child left behind may hold these open for as long as it runs.
    child.stdout.destroy()
    child.stderr.destroy()
  }
}

async function settlesWithin(done: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<false>((resolve) => { timer = setTimeout(() => setImmediate(() => resolve(false)), ms) })
  const settled = await Promise.race([done.then(() => true), late])
  clearTimeout(timer)
  return settled
}

/** False unless the pipe took every byte: the child closed it early, and its exit status may say why. */
async function feed(stdin: Writable, input: AsyncIterable<Buffer>): Promise<boolean> {
  const closed = new Promise<false>((resolve) => {
    stdin.once('close', () => resolve(false))
    stdin.on('error', () => resolve(false))
  })
  for await (const chunk of input) {
    const written = new Promise<boolean>((resolve) => { stdin.write(chunk, (err) => resolve(!err)) })
    if (!await Promise.race([written, closed])) return false
  }
  stdin.end()
  return true
}

/** An incomplete archive is returned, not thrown: a failed child's own message explains it better. */
async function receive(
  stdout: Readable, output?: (stdout: AsyncIterable<Buffer>) => Promise<void>,
): Promise<IncompleteArchiveError | null> {
  if (!output) {
    stdout.resume()
    return null
  }
  // When a child exits, Node discards the output that nothing listens for yet,
  // and `output` may create its folder before it reads.
  stdout.on('readable', () => undefined)
  try {
    await output(stdout)
    return null
  } catch (err) {
    if (err instanceof IncompleteArchiveError) return err
    throw err
  }
}

/** Keeps the last `max` bytes of a stream, whatever the size of its chunks. */
export class Tail {
  private chunks: Buffer[] = []
  private length = 0

  constructor(private readonly max: number) {}

  add(chunk: Buffer): void {
    this.chunks.push(chunk)
    this.length += chunk.length
    if (this.length > 2 * this.max) this.join()
  }

  toString(): string {
    return this.join().toString('utf8')
  }

  private join(): Buffer {
    const all = Buffer.concat(this.chunks).subarray(-this.max)
    this.chunks = [all]
    this.length = all.length
    return all
  }
}
