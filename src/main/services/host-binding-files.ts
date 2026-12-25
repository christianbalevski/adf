import { accessSync, constants, existsSync, lstatSync, statSync } from 'node:fs'
import { delimiter, dirname, extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { HostBindingContext, HostPathNote, HostProcessFacts } from '../../shared/utils/host-stream-bindings'
import { canonicalizePath, containsPath } from '../utils/tracked-paths'
import { hostWorkspacePath } from './host-exec.service'

/**
 * What a host binding's command leads to on this computer: the file its
 * program name stands for, real paths, and places the agent can write. The
 * runtime starts the file found here, so the owner sees what is started.
 */

const WINDOWS = process.platform === 'win32'

/** The folder a host command runs in, as spawn resolves it. */
export function hostBindingFolder(cwd: string | undefined): string {
  return resolve(cwd ?? '.')
}

export function hostBindingContext(
  agent: { agentId: string; filePath: string },
  resolveWs: HostBindingContext['resolveWs'],
): HostBindingContext {
  return { resolveWs, resolveFolder: hostBindingFolder, inspect: (command, cwd, withNotes) => inspectHostProcess(command, hostBindingFolder(cwd), withNotes ? agent : null) }
}

/** Opening a UNC path sends this computer's sign-in to a server the agent file names. */
const isRemote = (path: string): boolean => WINDOWS && /^[\\/]{2}/.test(path)
const realPath = (path: string): string => (isRemote(path) ? path : canonicalizePath(path))

/** Always looked up anew. The notes are for the owner to read only, so without `agent` they are left out. */
function inspectHostProcess(command: readonly string[], folder: string, agent: { agentId: string; filePath: string } | null): HostProcessFacts {
  const program = findProgram(command[0] ?? '', folder)
  return {
    folder: realPath(folder),
    program: program && { ...program, real: realPath(program.path) },
    ...(agent ? { notes: pathNotes(command, folder, program?.path, agent) } : {}),
  }
}

function pathNotes(command: readonly string[], folder: string, program: string | undefined, agent: { agentId: string; filePath: string }): HostPathNote[] {
  const places = [
    { place: 'workspace', path: canonicalizePath(hostWorkspacePath(agent.agentId)) },
    { place: 'agent_folder', path: canonicalizePath(dirname(agent.filePath)) },
  ] as const
  const notes: HostPathNote[] = []
  const check = (what: HostPathNote['what'], path: string): void => {
    if (isRemote(path)) { notes.push({ what, path, remote: true }); return }
    const real = realPath(path)
    const place = places.find(p => containsPath(p.path, real))
    if (place) notes.push({ what, path, place: place.place })
    if (isThroughLink(path)) notes.push({ what, path, linkTo: real })
  }

  if (program) check('program', program)
  for (const path of new Set(command.slice(1).flatMap(argument => pathsIn(argument, folder)))) {
    if (path !== folder && (isRemote(path) || existsSync(path))) check('argument', path)
  }
  check('folder', folder)
  return notes
}

/** The files an argument can name: `script.js`, `--require=./x.js`, `file:///x.js`. */
function pathsIn(argument: string, folder: string): string[] {
  const value = argument.slice(argument.indexOf('=') + 1)
  return [...new Set([argument, value])].filter(text => text !== '' && text.length <= 4096 && !text.includes('\0')).map(text => {
    try { if (/^file:/i.test(text)) return fileURLToPath(text) } catch { /* not a file URL after all */ }
    return resolve(folder, text)
  })
}

/** The file that starting `name` in `folder` runs, found as the OS finds it. */
function findProgram(name: string, folder: string): { path: string; searched: boolean } | null {
  if (name === '' || name.includes('\0')) return null
  const searched = !(WINDOWS ? /[\\/:]/ : /\//).test(name)
  const search = (process.env.PATH ?? (WINDOWS ? '' : '/usr/local/bin:/usr/bin:/bin')).split(delimiter)
    .map(entry => (WINDOWS ? entry.replace(/^"|"$/g, '') : entry))
    .filter(entry => !WINDOWS || entry !== '')
  const folders = !searched ? [folder]
    : [...(WINDOWS && process.env.NoDefaultCurrentDirectoryInExePath === undefined ? [folder] : []), ...search.map(entry => resolve(folder, entry))]
  for (const from of folders) {
    const path = resolve(from, name)
    if (isRemote(path) && isRemote(resolve(folder, searched ? '' : name))) return { path, searched }
    for (const candidate of WINDOWS ? [...(extname(name) ? [path] : []), `${path}.com`, `${path}.exe`] : [path]) {
      if (isProgram(candidate)) return { path: candidate, searched }
    }
  }
  return null
}

function isProgram(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    if (!WINDOWS) accessSync(path, constants.X_OK)
    return true
  } catch {
    // Windows app aliases (python.exe from the Store) cannot be opened, only seen.
    try { return WINDOWS && !lstatSync(path).isDirectory() } catch { return false }
  }
}

function isThroughLink(path: string): boolean {
  for (let at = path; ; at = dirname(at)) {
    try { if (lstatSync(at).isSymbolicLink()) return true } catch { /* not there: its parents can still be links */ }
    if (dirname(at) === at) return false
  }
}
