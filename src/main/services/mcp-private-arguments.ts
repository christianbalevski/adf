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
const SECRET_FLAG = /key|token|secret|pass|pwd|cred|auth/i
const FLAG = /^--?(?:[a-z]+(?:[._-][a-z]+)*\d?)?$/i
/** Names and lists of names. A word of 16 letters or more can be a generated password, and one with a dot a host. */
const WORDS = /^[a-z]{1,15}(?:[,_-][a-z]{1,15})*$/i
/** A number, a version or a size; four parts are an IP address. */
const NUMBER = /^-?v?\d{1,8}(?:\.\d{1,8}){0,2}(?:ms|[smhd]|[kmgt]i?b?|px|%)?$|^\d{1,5}[x,]\d{1,5}$/i
const MAX_LENGTH = 80

const isHarmlessFlag = (arg: string): boolean => FLAG.test(arg) && !SECRET_FLAG.test(arg)

/** What is not known to be harmless is private: a key cannot be told from other text. */
function isHarmless(arg: string): boolean {
  if (arg.length > MAX_LENGTH) return false
  const [, flag, value] = /^(-[^=]*)=(.*)$/s.exec(arg) ?? []
  if (flag !== undefined) return isHarmlessFlag(flag) && (value === '' || WORDS.test(value) || NUMBER.test(value))
  return isHarmlessFlag(arg) || WORDS.test(arg) || NUMBER.test(arg)
}

/**
 * Whether the arguments of a local server can hold something of the owner: a
 * key, an address, a path. A secret-like flag counts itself, whatever follows it.
 */
export function hasPrivateArguments(registration: McpServerRegistration): boolean {
  const args = (registration.args ?? []).filter(Boolean)
  const program = programLength(registration, args)
  return args.slice(0, program).some(arg => PRIVATE_SOURCE.test(arg)) || !args.slice(program).every(isHarmless)
}
