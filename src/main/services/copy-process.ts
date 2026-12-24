import { spawn } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { basename } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { killTree, trackChild } from '../utils/child-registry'
import { IncompleteArchiveError, CopyError } from './copy-archive'

const STDERR_TAIL = 256 * 1024
/** A process the child left behind can hold stderr open after the child exits. */
const STDERR_GRACE_MS = 250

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
  let stderr = Buffer.alloc(0)
  child.stderr.on('data', (chunk: Buffer) => { stderr = Buffer.concat([stderr, chunk]).subarray(-STDERR_TAIL) })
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
    let timer: NodeJS.Timeout | undefined
    await Promise.race([stderrEnd, new Promise((resolve) => { timer = setTimeout(resolve, STDERR_GRACE_MS) })])
    clearTimeout(timer)
    if (code === 0 && incomplete) throw incomplete
    if (code === 0 && !complete) throw new CopyError('The target stopped reading before the copy was complete.')
    return { code, stderr: stderr.toString('utf8') }
  } catch (err) {
    killTree(child)
    child.stdin.destroy()
    child.stdout.destroy()
    child.stderr.destroy()
    await Promise.allSettled([sent, received])
    throw err
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/** False when the child closed its stdin first; its exit status then says why. */
async function feed(stdin: Writable, input: AsyncIterable<Buffer>): Promise<boolean> {
  let open = true
  const closed = new Promise<void>((resolve) => {
    const stop = (): void => { open = false; resolve() }
    stdin.once('close', stop)
    stdin.on('error', stop)
  })
  for await (const chunk of input) {
    if (!open) return false
    if (!stdin.write(chunk)) await Promise.race([new Promise((resolve) => { stdin.once('drain', resolve) }), closed])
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
  try {
    await output(stdout)
    return null
  } catch (err) {
    if (err instanceof IncompleteArchiveError) return err
    throw err
  }
}

/**
 * Tar cannot store sockets: GNU, BusyBox and BSD tar leave them out with a
 * warning and still succeed. Returns the names in those warnings.
 */
export function specialFilesLeftOut(stderr: string): string[] {
  return [...stderr.matchAll(/^\S*tar: (.+): [^:\n]*(?:socket|(?:file|door) ignored)[^:\n]*$/gm)].map((match) => match[1])
}

/** A child's message for the agent, without local paths, addresses or sign-in names. */
export function publicReason(message: string, hostPath: string): string {
  let text = message
  for (const [path, label] of [[hostPath, '<local copy>'], [tmpdir(), '<temp>'], [homedir(), '<home>']]) {
    if (path.length < 2) continue
    for (const form of [path.replaceAll('\\', '\\\\'), path, path.replaceAll('\\', '/')]) text = text.replaceAll(form, label)
  }
  return text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"']+/gi, '<connection>')
    .replace(/\b[\w.-]+@[\w.-]+/g, '<connection>')
    .replace(/\bdial (\w+) \S+/g, 'dial $1 <connection>')
    .replace(/\p{Cc}+/gu, ' ')
    .trim()
    .slice(-600)
}

/** ssh exits with 255 for its own failures, and its messages name the host, the user and key files. */
export function sshFailure(stderr: string): string {
  if (/host key verification failed|host identification has changed/i.test(stderr)) return 'the SSH host key is unknown or has changed'
  if (/permission denied|too many authentication failures/i.test(stderr)) return 'the SSH server refused the sign-in'
  if (/could not resolve/i.test(stderr)) return 'the SSH host name could not be resolved'
  if (/timed out/i.test(stderr)) return 'the SSH connection timed out'
  if (/refused/i.test(stderr)) return 'the SSH connection was refused'
  return 'the SSH connection failed'
}
