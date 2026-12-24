/**
 * Texts of external copies that an agent may see. Remote output is hostile: it
 * is cut to a fixed length before anything looks at it, and it can hold hosts,
 * users and key paths of a connection the agent must not learn about.
 */

/** A reason written here for the agent: it never holds a host path or a connection detail. */
export class CopyError extends Error {}
/** The archive is empty or stops inside. The exit status of the sender usually says why. */
export class IncompleteArchiveError extends CopyError {}
/** Its message is raw output of the container engine, not yet fit for an agent. */
export class EngineError extends Error {
  constructor(message: string, readonly engine: string, readonly code: number) { super(message) }
}

const MAX_INPUT = 2000
const MAX_REASON = 600

/** Escapes control and text direction characters, which can disguise the text around them. */
export function visible(text: string): string {
  return text.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/** A name in a message: quoted, cut and visible. */
export const show = (name: string): string => visible(JSON.stringify(name.length > 200 ? `${name.slice(0, 200)}…` : name))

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

const NO_SOURCE = 'there is no such file or directory on the target'
/** The tar of macOS and BSD leaves out the reason when it cannot enter a folder. */
const NO_FOLDER = 'the folder does not exist on the target or may not be opened'
const DENIED = 'the target denied access'

/** What went wrong between this computer and the engine, or in the engine itself. */
const ENGINE_FAILURES: Array<[RegExp, (engine: string) => string]> = [
  // First: Podman adds a `connection reset` line to this one. crun puts the program's name in the middle.
  [/executable file .{0,200}not found/i, () => 'the container has no sh or tar program'],
  [/\b(?:context|connection) ["'][^"']{1,200}["'].{0,40}(?:not found|does not exist)/i, (engine) => `${engine} has no saved connection with the name in this target`],
  [/permission denied.{0,80}(?:docker (?:api|daemon)|\.sock)|\.sock\b.{0,200}permission denied/i, (engine) => `the user of this computer may not use ${engine}`],
  [/(?:cannot|unable to|failed to) connect|docker daemon socket|error during connect|dial-stdio|\b(?:dial|read|write) (?:tcp|udp|unix)\b/i, unreachable],
  [/connection (?:refused|reset|closed|timed out)|i\/o timeout|no such host|could not resolve|handshake|no route to host|network is unreachable|\(publickey|host key/i, unreachable],
  [/no such container|no container with/i, () => 'the container does not exist'],
  [/is not running|container state improper/i, () => 'the container is not running'],
]

function unreachable(engine: string): string {
  return `${engine} is not reachable; check that it runs and that its saved connection works`
}

/** What went wrong with the paths. A download only reads, so `not a directory` means that its path does not exist. */
const PATH_FAILURES = (download: boolean): Array<[RegExp, string]> => [
  [/cannot overwrite|must be a directory|not a directory/i, download ? NO_SOURCE : 'the destination exists on the target and is not of the same kind (file or directory)'],
  [/no such file|could not find|not found|could not be found|can't cd to/i, NO_SOURCE],
  [/no space left/i, 'the disk of the target is full'],
  [/read-only file system/i, 'the target is read-only there'],
  [/permission denied|operation not permitted/i, DENIED],
  [/could not chdir to/i, NO_FOLDER],
]

export interface FailedStep {
  download?: boolean
  /** The target sent files before it failed, so its message is about one of those, not about the requested path. */
  started?: boolean
}

/**
 * Why a child failed. Known failures get a fixed sentence, programs on the
 * target may add their message, and anything else is reduced to the exit code:
 * a host can be a single word that no rule would recognise.
 */
export function failureReason(program: string, code: number, stderr: string, { download = false, started = false }: FailedStep = {}): string {
  const text = tail(stderr, MAX_INPUT)
  // ssh keeps 255 for its own failures.
  if (program === 'ssh' && code === 255) return sshFailure(text)
  const fromTools = text.split('\n').filter(fromTarget)
  const paths = (message: string): string | undefined => PATH_FAILURES(download).find(([pattern]) => pattern.test(message))?.[1]
  if (fromTools.length === 0) {
    const known = program === 'ssh' ? undefined : ENGINE_FAILURES.find(([pattern]) => pattern.test(text))?.[1](program) ?? paths(text)
    return known ?? `${program} exited with code ${code}`
  }
  const message = fromTools.join(' ')
  return (download && !started && paths(message)) || `${program} exited with code ${code}: ${hideDetails(message)}`
}

export function sshFailure(stderr: string): string {
  if (/host key verification failed|host identification has changed/i.test(stderr)) return 'the SSH host key is unknown or has changed'
  if (/permission denied|too many authentication failures/i.test(stderr)) return 'the SSH server refused the sign-in'
  if (/could not resolve/i.test(stderr)) return 'the SSH host name could not be resolved'
  if (/timed out/i.test(stderr)) return 'the SSH connection timed out'
  if (/refused/i.test(stderr)) return 'the SSH connection was refused'
  return 'the SSH connection failed'
}

/** Removes addresses and sign-in names from a message of a program on the target, word by word. */
function hideDetails(message: string): string {
  const words = message.split(/[\s\p{Cc}]+/u).filter(Boolean).map((word) => (isDetail(trimPunctuation(word)) ? '<hidden>' : word))
  return visible(tail(words.join(' '), MAX_REASON))
}

function trimPunctuation(word: string): string {
  let start = 0
  let end = word.length
  while (start < end && '"\'`([{<,;='.includes(word[start])) start++
  while (end > start && '"\'`)]}>,;:.='.includes(word[end - 1])) end--
  return word.slice(start, end)
}

function isDetail(word: string): boolean {
  if (word.includes('://') || /(?:^|[^\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/.test(word)) return true
  if (/^[[\]0-9a-f:.]+(?:%[\w.-]+\]?(?::\d+)?)?$/i.test(word) && word.split(':').length > 2) return true
  // `name@version` is a common folder name, so a path may hold one.
  return word.indexOf('@') > 0 && !word.includes('/')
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
