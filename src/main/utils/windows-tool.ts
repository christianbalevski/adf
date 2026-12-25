import { win32 } from 'path'

/**
 * The full path of a tool that ships with Windows. A program started by bare
 * name is looked up in the current folder first, which can hold any file.
 */
export function windowsTool(name: string): string {
  const system = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
  return name === 'powershell' ? win32.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe') : win32.join(system, `${name}.exe`)
}

/** The command that finds a program on PATH, without the current folder, where `where` would look first. */
export function findOnPathCommand(program: string, platform: NodeJS.Platform = process.platform): [command: string, args: string[]] {
  return platform === 'win32' ? [windowsTool('where'), [`$PATH:${program}`]] : ['which', [program]]
}

/** While this variable exists, Windows does not look for programs in the current folder. Its value has no meaning. */
const LOOKUP_KEY = 'NoDefaultCurrentDirectoryInExePath'
/** Studio's own value, so that a daemon it starts can go without: commands of agents and builds run there. */
const STUDIO_VALUE = 'adf-studio'

/** Studio's process starts programs from PATH and Windows only, never from the folder it was opened in. */
export function skipCurrentFolderLookup(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32' && env[LOOKUP_KEY] === undefined) env[LOOKUP_KEY] = STUDIO_VALUE
}

/** Set by skipCurrentFolderLookup, not by the user. */
export function isStudioLookupSetting(key: string, value: string | undefined): boolean {
  return key.toLowerCase() === LOOKUP_KEY.toLowerCase() && value === STUDIO_VALUE
}
