import type { McpServerRegistration } from '../../shared/types/ipc.types'
import { BOOLEAN_FLAGS, managedFastPathPackageIndex } from './mcp-spawn-utils'

/** The flag that names the package when the command to run has another name (`uvx --from <source> <command>`). */
const SOURCE_FLAGS: Record<string, string[]> = { npx: ['-p', '--package'], uvx: ['--from'] }

/** How many of the first arguments only name the program, read as resolveMcpSpawnConfig does. */
function programLength({ npmPackage, pypiPackage, command }: McpServerRegistration, args: string[]): number {
  if (npmPackage) return args[0] === '-y' && args[1] === npmPackage ? 2 : 0
  if (pypiPackage || (command !== 'npx' && command !== 'uvx')) return 0
  const flag = args.findIndex(arg => !BOOLEAN_FLAGS.has(arg))
  const source = SOURCE_FLAGS[command].includes(args[flag]) ? flag + 2 : 0
  return source + managedFastPathPackageIndex(args.slice(source)) + 1
}

/** A user name, password or query in the address of a package, also in `name @ address`. */
const PRIVATE_SOURCE = /\/\/[^/]*@|\?/

/** Anywhere in the name: --apikey, --db-pass and --authToken too. */
const SECRET_FLAG = /key|token|secret|pass|pw|cred|auth/i
/** A short flag can have its value attached (`-pS3cr3t`), so only a long one can have more than one digit: --http2-only, --i18n. */
const FLAG = /^(?:-[a-z]{1,15}(?:[._-][a-z]{1,15})*\d?|--(?:(?:[a-z]{1,15}\d{0,3}|[a-z]\d{1,3}[a-z])(?:[._-](?:[a-z]{1,15}\d{0,3}|[a-z]\d{1,3}[a-z]))*)?)$/i
/** Names and lists of names. A word of 16 letters or more can be a generated password, and one with a dot a host. */
const WORDS = /^[a-z]{1,15}(?:[,_-][a-z]{1,15})*$/i
/** A number, a version or a size; four parts are an IP address. */
const NUMBER = /^v?\d{1,8}(?:\.\d{1,8}){0,2}(?:ms|[smhd]|[kmgt]i?b?)?$|^\d{1,5}[x,]\d{1,5}$/i
const TIME_ZONE = /^(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific|Etc)(?:\/[A-Za-z_-]{1,20}){1,2}$/
/** Of a cloud: us-east-1, europe-west4. */
const REGION = /^[a-z]{2,15}(?:-[a-z]{1,15}){1,2}-?\d$/
const MAX_LENGTH = 80

const isHarmlessFlag = (arg: string): boolean => FLAG.test(arg) && !SECRET_FLAG.test(arg)
const isHarmlessValue = (arg: string): boolean => [WORDS, NUMBER, TIME_ZONE, REGION].some(known => known.test(arg))

/** What is not known to be harmless is private: a key cannot be told from other text. */
function isHarmless(arg: string): boolean {
  if (arg.length > MAX_LENGTH) return false
  const [, flag, value] = /^(-[^=]*)=(.*)$/.exec(arg) ?? []
  return flag === undefined ? isHarmlessFlag(arg) || isHarmlessValue(arg) : isHarmlessFlag(flag) && isHarmlessValue(value)
}

/**
 * Whether the arguments of a local server can hold something of the owner: a
 * key, an address, a path. A secret-like flag counts itself, whatever follows it.
 */
export function hasPrivateArguments(registration: McpServerRegistration): boolean {
  // An args list edited by hand can hold numbers.
  const args = (registration.args ?? []).filter(Boolean).map(String)
  const program = programLength(registration, args)
  return args.slice(0, program).some(arg => PRIVATE_SOURCE.test(arg)) || !args.slice(program).every(isHarmless)
}
