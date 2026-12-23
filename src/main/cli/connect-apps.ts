// `adf connect <agent> --add <app>`: run the app's own "mcp add" command, so
// the app keeps its settings file in its own format. Its real executable is
// started, never a .cmd or .ps1 shim: no shell sees the agent's path.

import { execFile } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { CLAUDE_CODE_INSTALL_URL, probeClaudeCode } from '../providers/claude-subscription/claude-code'

export const CONNECT_APPS = ['claude', 'codex'] as const
export type ConnectApp = typeof CONNECT_APPS[number]
export const isConnectApp = (value: string): value is ConnectApp => (CONNECT_APPS as readonly string[]).includes(value)
export const APP_NAMES: Record<ConnectApp, string> = { claude: 'Claude Code', codex: 'Codex' }

/** A program and the arguments that come before ours. */
export type AppCommand = string[]
export interface AppResult { code: number; output: string }
export interface AppIo {
  find(app: ConnectApp): Promise<AppCommand | null>
  run(command: AppCommand, args: string[]): Promise<AppResult>
}

/** Codex on PATH, else the copy its Windows desktop app keeps for itself (both read ~/.codex). */
export function findCodex(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): AppCommand | null {
  const windows = platform === 'win32'
  for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)) {
    const exe = join(dir, windows ? 'codex.exe' : 'codex')
    if (existsSync(exe)) return [exe]
    // npm's codex.cmd starts this script.
    const script = join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
    if (windows && existsSync(script)) return [process.execPath, script]
  }
  if (!windows || !env.LOCALAPPDATA) return null
  const root = join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin')
  if (!existsSync(root)) return null
  const copies = readdirSync(root).map((name) => join(root, name, 'codex.exe')).filter((path) => existsSync(path))
  copies.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  return copies.length ? [copies[0]] : null
}

export const appIo: AppIo = {
  async find(app) {
    if (app === 'codex') return findCodex()
    const probe = await probeClaudeCode()
    return probe.found ? [probe.install.path] : null
  },
  run: ([file, ...first], args) => new Promise((done) => {
    execFile(file, [...first, ...args], { timeout: 60_000, windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0
      done({ code, output: `${stdout}${stderr}`.trim() || (err?.message ?? '') })
    }).stdin?.end()
  }),
}

/** Add the server to the app for every project. Throws the sentence to show. */
export async function addToApp(app: ConnectApp, name: string, server: string[], io: AppIo = appIo): Promise<void> {
  const label = APP_NAMES[app]
  const command = await io.find(app)
  if (!command) throw new Error(`${label} was not found on this computer. Install it first: ${app === 'claude' ? CLAUDE_CODE_INSTALL_URL : 'https://github.com/openai/codex'}`)
  const scope = app === 'claude' ? ['--scope', 'user'] : []
  // Codex replaces an entry of the same name without a word; it may be another server. Claude Code refuses by itself.
  const taken = app === 'codex' && (await io.run(command, ['mcp', 'get', name])).code === 0
  const added = taken ? { code: 1, output: `MCP server ${name} already exists.` } : await io.run(command, ['mcp', 'add', ...scope, name, '--', ...server])
  if (added.code === 0) return
  const hint = /already exists/i.test(added.output) ? `\nTo replace it, run this first: ${app} mcp remove ${[...scope, name].join(' ')}` : ''
  throw new Error(`${label} did not add the agent: ${added.output}${hint}`)
}
