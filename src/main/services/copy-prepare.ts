/**
 * The first step of a copy to a target: refuse what would replace something of
 * the other kind, then create the folders. Tar must do neither, because GNU tar
 * deletes a file to make room for a folder, and an empty folder for a file.
 */
import { CopyError, show } from './copy-errors'

export const shellQuote = (s: string): string => "'" + s.replaceAll("'", "'\\''") + "'"

/** Printed when the whole script succeeded: a command that never ran can also exit with 0. */
export const COPIED = 'adf-copied'
const OTHER_KIND_CODE = 79
const OTHER_KIND_MARK = 'adf-other-kind:'
/** Below the 128 KiB that Linux accepts as one argument, in case `printf` is not built in. */
const MAX_LINE = 60_000

/**
 * Reads commands from stdin up to a line with a dot, and leaves the rest of
 * stdin to tar: `read` takes no byte beyond its line. `d` and `f` stop at a path
 * that exists and is not a directory, or not a file.
 */
export const PREPARE_SCRIPT = [
  'LC_ALL=C; export LC_ALL',
  `k() { printf '${OTHER_KIND_MARK}%s\\n' "$1" >&2; exit ${OTHER_KIND_CODE}; }`,
  'd() { for p do [ ! -e "$p" ] || [ -d "$p" ] || k "$p"; done; }',
  'f() { for p do [ ! -e "$p" ] || [ -f "$p" ] || k "$p"; done; }',
  'l=; while IFS= read -r l; do [ "$l" != . ] || break; eval "$(printf %b "$l")" || exit 1; done',
  '[ "$l" = . ] || exit 1',
].join('; ')

/**
 * Input for PREPARE_SCRIPT, run in the working directory: makes `into` and
 * enters it, checks every path below it, and only then makes the folders.
 */
export async function* prepareInput(into: string, folders: string[], files: string[]): AsyncGenerator<Buffer> {
  const root = shellQuote(`./${into}`)
  yield line(`d ${root} && mkdir -p ${root} && cd ${root}`)
  yield* lines('d', folders)
  yield* lines('f', files)
  const parents = new Set(folders.map((folder) => folder.slice(0, Math.max(0, folder.lastIndexOf('/')))))
  yield* lines('mkdir -p', folders.filter((folder) => !parents.has(folder)))
  yield Buffer.from('.\n')
}

function* lines(command: string, names: string[]): Generator<Buffer> {
  let words = ''
  for (const name of names) {
    const word = ` ${escape(shellQuote(`./${name}`))}`
    if (words && words.length + word.length > MAX_LINE) {
      yield Buffer.from(`${command}${words}\n`)
      words = ''
    }
    words += word
  }
  if (words) yield Buffer.from(`${command}${words}\n`)
}

const line = (command: string): Buffer => Buffer.from(`${escape(command)}\n`)

/** For `printf %b`: only printable ASCII travels, so no shell trips over a newline or a byte it uses itself. */
function escape(command: string): string {
  return Buffer.from(command).toString('latin1')
    .replace(/[^ -[\]-~]/g, (c) => `\\0${c.charCodeAt(0).toString(8).padStart(3, '0')}`)
}

/** The refusal, if the script stopped at a path of the other kind. */
export function otherKindError(result: { code: number; stderr: string }): CopyError | undefined {
  if (result.code !== OTHER_KIND_CODE) return undefined
  const at = result.stderr.lastIndexOf(OTHER_KIND_MARK)
  const path = at < 0 ? '' : result.stderr.slice(at + OTHER_KIND_MARK.length).split('\n', 1)[0].replace(/^\.\//, '')
  return new CopyError(`The copy failed: ${path ? show(path) : 'the destination'} exists on the target and is not of the same kind (file or directory).`)
}
