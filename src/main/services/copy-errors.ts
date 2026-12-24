/**
 * Texts of external copies that an agent may see. Remote output is hostile: it
 * is cut to a fixed length before anything looks at it, and it can hold hosts,
 * users and key paths of a connection the agent must not learn about.
 */
import { homedir, tmpdir } from 'node:os'

/** A reason written here for the agent: it never holds a host path or a connection detail. */
export class CopyError extends Error {}
/** The archive is empty or stops inside. The exit status of the sender usually says why. */
export class IncompleteArchiveError extends CopyError {}
/** Its message is raw output of the container engine, not yet fit for an agent. */
export class EngineError extends Error {
  constructor(message: string, readonly engine: string, readonly code: number) { super(message) }
}

export const OTHER_KIND = 'the destination already exists on the target and is not of the same kind (file or directory)'

const MAX_INPUT = 2000
const MAX_REASON = 600

/** Escapes control and text direction characters, which can disguise the text around them. */
export function visible(text: string): string {
  return text.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/** The last `max` characters, from the start of a word. */
function tail(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(-max)
  const space = cut.search(/\s/)
  return space < 0 ? '' : cut.slice(space + 1)
}

/** Programs the copy runs on the target. Their messages name paths there, which the agent may know. */
const TARGET_PROGRAMS = new Set(['tar', 'bsdtar', 'mkdir', 'sh', 'bash', 'dash', 'ash', 'zsh', 'ksh', 'busybox'])

function fromTarget(line: string): boolean {
  const program = line.slice(0, Math.max(0, line.indexOf(':')))
  return TARGET_PROGRAMS.has(program.slice(program.lastIndexOf('/') + 1).replace(/^-/, ''))
}

const ENGINE_FAILURES: Array<[RegExp, string]> = [
  [/(?:cannot|unable to|failed to) connect|docker daemon socket|error during connect|dial-stdio|\b(?:dial|read|write) (?:tcp|udp|unix)\b/i, 'unreachable'],
  [/connection (?:refused|reset|closed|timed out)|i\/o timeout|no such host|could not resolve|handshake|no route to host|network is unreachable|\(publickey|host key/i, 'unreachable'],
  [/no such container|no container with/i, 'the container does not exist'],
  [/is not running|container state improper/i, 'the container is not running'],
  [/executable file not found/i, 'the container has no tar or mkdir program'],
  [/cannot overwrite|must be a directory|not a directory/i, OTHER_KIND],
  [/no such file|could not find|not found|could not be found/i, 'there is no such file or directory on the target'],
  [/no space left/i, 'the disk of the target is full'],
  [/read-only file system/i, 'the target is read-only there'],
  [/permission denied|operation not permitted/i, 'the target denied access'],
]

/** Why a child failed. Known failures get a fixed sentence; otherwise the exit code and what is safe of its message. */
export function failureReason(program: string, code: number, stderr: string, hostPath: string): string {
  const text = tail(stderr, MAX_INPUT)
  // ssh keeps 255 for its own failures.
  if (program === 'ssh' && code === 255) return sshFailure(text)
  const fromTools = text.split('\n').filter(fromTarget)
  if (fromTools.length === 0 && program !== 'ssh') {
    const known = ENGINE_FAILURES.find(([pattern]) => pattern.test(text))?.[1]
    if (known) return known === 'unreachable' ? `${program} is not reachable; check that it runs and that its saved connection works` : known
  }
  const rest = fromTools.length > 0 ? hideDetails(fromTools.join(' '), hostPath, false) : hideDetails(text, hostPath, true)
  return `${program} exited with code ${code}${rest ? `: ${rest}` : ''}`
}

export function sshFailure(stderr: string): string {
  if (/host key verification failed|host identification has changed/i.test(stderr)) return 'the SSH host key is unknown or has changed'
  if (/permission denied|too many authentication failures/i.test(stderr)) return 'the SSH server refused the sign-in'
  if (/could not resolve/i.test(stderr)) return 'the SSH host name could not be resolved'
  if (/timed out/i.test(stderr)) return 'the SSH connection timed out'
  if (/refused/i.test(stderr)) return 'the SSH connection was refused'
  return 'the SSH connection failed'
}

/** In engine and connection messages, the word after one of these is a detail of the connection. */
const DETAIL_FOLLOWS = new Set(['-l', '-p', '-i', '-J', '-F', '-o', 'user', 'host', 'hostname', 'port', 'lookup', 'connection', 'identity', 'key', 'login'])

/**
 * Removes local paths, addresses and sign-in names, word by word. `strict` is
 * for messages that are not from a program on the target: there, every path and
 * every dotted name goes too.
 */
export function hideDetails(message: string, hostPath: string, strict: boolean): string {
  let text = tail(message, MAX_INPUT)
  for (const [path, label] of [[hostPath, '<local>'], [tmpdir(), '<local>'], [homedir(), '<local>']]) {
    if (path.length < 2) continue
    for (const form of [path.replaceAll('\\', '\\\\'), path, path.replaceAll('\\', '/')]) text = text.replaceAll(form, label)
  }
  let previous = ''
  const words = text.split(/[\s\p{Cc}]+/u).filter(Boolean).map((word) => {
    const core = trimPunctuation(word)
    const hide = isDetail(core, strict) || (strict && DETAIL_FOLLOWS.has(previous))
    previous = core.toLowerCase()
    return hide ? '<hidden>' : word
  })
  return visible(tail(words.join(' '), MAX_REASON))
}

function trimPunctuation(word: string): string {
  let start = 0
  let end = word.length
  while (start < end && '"\'`([{<,;='.includes(word[start])) start++
  while (end > start && '"\'`)]}>,;:.='.includes(word[end - 1])) end--
  return word.slice(start, end)
}

function isDetail(word: string, strict: boolean): boolean {
  const path = word.includes('/') || word.includes('\\')
  if (word.includes('://') || /(?:^|[^\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/.test(word)) return true
  if (/^[[\]0-9a-f:.%]+$/i.test(word) && word.split(':').length > 2) return true
  // `name@version` is a common folder name, so a path in a tar message may hold one.
  if (word.indexOf('@') > 0 && (strict || !path)) return true
  return strict && (path || /^[\w-]+(?:\.[\w-]+)+$/.test(word) || /:\d{1,5}$/.test(word))
}

/**
 * Tar cannot store sockets: GNU, BusyBox and BSD tar leave them out with a
 * warning and still succeed. Returns the names in those warnings.
 */
export function specialFilesLeftOut(stderr: string): string[] {
  const names: string[] = []
  for (const line of stderr.split('\n')) {
    const start = line.indexOf(': ')
    const end = line.lastIndexOf(': ')
    if (end <= start || !line.slice(0, start).endsWith('tar') || line.length - end > 200) continue
    if (/socket|(?:file|door) ignored/.test(line.slice(end))) names.push(unescapeOctal(line.slice(start + 2, end)))
  }
  return names
}

/** GNU tar writes non-ASCII bytes of a name as `\303\274` in the C locale. */
function unescapeOctal(name: string): string {
  if (!/\\[0-3][0-7]{2}/.test(name)) return name
  const bytes = name.replace(/[^\0-\x7f]/gu, (c) => Buffer.from(c).toString('latin1'))
    .replace(/\\([0-3][0-7]{2})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)))
  return Buffer.from(bytes, 'latin1').toString('utf8')
}
