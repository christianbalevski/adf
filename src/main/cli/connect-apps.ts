// `adf connect <agent> --add <app>`: run the app's own "mcp add" command, so
// the app keeps its settings file in its own format. Its real executable is
// started, never a .cmd or .ps1 shim: no shell sees the agent's path.

import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { RECORD_TOOL } from './connect-record'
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

/** The name Claude Code knows our plugin folder by: `claude plugin uninstall <agent>@adf`. */
export const CLAUDE_MARKETPLACE = 'adf'

/** The plugin of one agent: its MCP server, and the hooks that send it the conversation. */
export function claudePlugin(name: string, server: string[]): object {
  // Claude Code's name for a plugin's server. A hook with the short name does nothing, without an error.
  const hook = (event: string, text: string) => [{ hooks: [{
    type: 'mcp_tool', server: `plugin:${name}:${name}`, tool: RECORD_TOOL, timeout: 60,
    input: { event, session: '${session_id}', text, model: '${model}' },
  }] }]
  return {
    name, version: '1.0.0', description: `The ADF agent ${name}, with its conversations saved in its history.`,
    mcpServers: { [name]: { type: 'stdio', command: server[0], args: server.slice(1) } },
    hooks: { UserPromptSubmit: hook('prompt', '${prompt}'), Stop: hook('stop', '${last_assistant_message}') },
  }
}

/**
 * Add the agent to Claude Code as a plugin, for every project. Hooks need a
 * settings file or a plugin, and Claude Code removes a plugin's server and
 * hooks together. It loads the plugin from `dir`, so running this again
 * replaces the command. Throws the sentence to show.
 */
export async function addPluginToClaude(name: string, server: string[], dir: string, io: AppIo = appIo): Promise<void> {
  const command = await io.find('claude')
  if (!command) throw new Error(`Claude Code was not found on this computer. Install it first: ${CLAUDE_CODE_INSTALL_URL}`)
  // The same agent twice would show each tool twice.
  if ((await io.run(command, ['mcp', 'get', name])).code === 0) {
    throw new Error(`Claude Code already has an MCP server named ${name}. To replace it, run this first: claude mcp remove --scope user ${name}`)
  }
  const id = `${name}@${CLAUDE_MARKETPLACE}`
  const plugin = join(dir, name, '.claude-plugin')
  const manifest = JSON.stringify(claudePlugin(name, server), null, 2)
  const file = join(plugin, 'plugin.json')
  if (existsSync(file) && agentOf(readFileSync(file, 'utf8')) !== agentOf(manifest)) {
    const installed = await io.run(command, ['plugin', 'list'])
    if (installed.code !== 0 || listsPlugin(installed.output, id)) {
      throw new Error(`Claude Code already has another agent named ${name}. To replace it, run this first: claude plugin uninstall ${id}`)
    }
  }
  mkdirSync(plugin, { recursive: true })
  writeFileSync(file, manifest)
  const names = readdirSync(dir).filter((entry) => existsSync(join(dir, entry, '.claude-plugin', 'plugin.json')))
  mkdirSync(join(dir, '.claude-plugin'), { recursive: true })
  writeFileSync(join(dir, '.claude-plugin', 'marketplace.json'), JSON.stringify({
    name: CLAUDE_MARKETPLACE, owner: { name: 'ADF' }, description: 'ADF agents on this computer',
    plugins: names.map((entry) => ({ name: entry, source: `./${entry}` })),
  }, null, 2))
  for (const args of [['marketplace', 'add', dir], ['marketplace', 'update', CLAUDE_MARKETPLACE], ['install', id, '--scope', 'user']]) {
    const done = await io.run(command, ['plugin', ...args])
    if (done.code !== 0) throw new Error(`Claude Code did not add the agent: ${done.output}`)
  }
}

/** The whole id: my-ava@adf is not ava@adf. */
const listsPlugin = (output: string, id: string): boolean => output.split(/\s+/).includes(id)

/** The agent a plugin's server command names. */
function agentOf(manifest: string): string | undefined {
  try {
    const { mcpServers } = JSON.parse(manifest) as { mcpServers: Record<string, { args: string[] }> }
    const { args } = Object.values(mcpServers)[0]
    return args[args.indexOf('connect') + 1]
  } catch { return undefined }
}

/** Add the server to the app for every project. `pluginDir` is where addPluginToClaude writes. Throws the sentence to show. */
export async function addToApp(app: ConnectApp, name: string, server: string[], io: AppIo = appIo, pluginDir?: string): Promise<void> {
  const label = APP_NAMES[app]
  const command = await io.find(app)
  if (!command) throw new Error(`${label} was not found on this computer. Install it first: ${app === 'claude' ? CLAUDE_CODE_INSTALL_URL : 'https://github.com/openai/codex'}`)
  // The plugin would stay beside the server: each tool twice, and still recording.
  const plugin = app === 'claude' && pluginDir ? join(pluginDir, name, '.claude-plugin', 'plugin.json') : null
  if (plugin && existsSync(plugin) && agentOf(readFileSync(plugin, 'utf8')) === server[server.indexOf('connect') + 1]) {
    const id = `${name}@${CLAUDE_MARKETPLACE}`
    if (listsPlugin((await io.run(command, ['plugin', 'list'])).output, id)) {
      throw new Error(`Claude Code already has ${name}, added with --record. To add it without recording, run this first: claude plugin uninstall ${id}`)
    }
  }
  const scope = app === 'claude' ? ['--scope', 'user'] : []
  // Codex replaces an entry of the same name without a word; it may be another server. Claude Code refuses by itself.
  const taken = app === 'codex' && (await io.run(command, ['mcp', 'get', name])).code === 0
  const added = taken ? { code: 1, output: `MCP server ${name} already exists.` } : await io.run(command, ['mcp', 'add', ...scope, name, '--', ...server])
  if (added.code === 0) return
  const hint = /already exists/i.test(added.output) ? `\nTo replace it, run this first: ${app} mcp remove ${[...scope, name].join(' ')}` : ''
  throw new Error(`${label} did not add the agent: ${added.output}${hint}`)
}
