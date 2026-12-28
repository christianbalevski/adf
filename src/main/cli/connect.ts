// `adf connect <agent>`: an agent's instructions, memory, files and history
// as an MCP server on stdio, so the user can work with the agent in another
// app (Claude Code, Codex, Cursor). The app's own model does the thinking;
// nothing here runs an ADF turn or timer. --tools adds the agent's own tools,
// --record adds the conversation to its history (connect-record.ts).
//
// The daemon is the only thing that touches the file. Each call opens a
// client session, holds the agent file in it, works and ends the session: no
// lock outlives a call, so several apps can use one agent, and a daemon
// restart between calls goes unnoticed. The daemon enforces the lease.
//
// The daemon's API speaks with the owner's voice, and the model in the other
// app is not the owner. So this module applies what binds the agent itself:
// the review gate, the owner's switches on fs_read and fs_write, and file
// protection (through POST …/files/batch, which checks it in the same
// transaction as the write).

import { basename, isAbsolute, join, resolve } from 'node:path'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { skillsRegistryRefusal } from '../adf/skill-indexer'
import { collectInjectedFiles, resolveInjectedFiles } from '../runtime/prompt-file-injection'
import { addPluginToClaude, addToApp, APP_NAMES, CLAUDE_MARKETPLACE, CONNECT_APPS, isConnectApp, type AppIo, type ConnectApp } from './connect-apps'
import { LoadedSessions, RECORD_TOOL, TurnRecorder } from './connect-record'
import { resolveDaemonUrl } from './daemon-url'
import { daemonSettingsDir } from '../daemon/daemon-token'
import { LOOP_RESET_TOOLS, TURN_ONLY_TOOLS } from '../tools/built-in/loop-reset-tools'
import type { ToolDiscoveryEntry } from '../tools/built-in/sys-get-config.tool'
import type { DaemonClient } from '../../shared/daemon-client/client'
import { DaemonError } from '../../shared/daemon-client/types'
import { shownText } from '../../shared/utils/review-text'
import type { LoopEntry } from '../../shared/types/adf-v02.types'
import type { HarnessInfo } from '../../shared/types/harness.types'

/** Claude Code moves a result over 50,000 characters into a file. */
const MAX_TEXT = 40_000
const MAX_LISTED_FILES = 200
const MAX_HISTORY_ENTRY = 4_000
const WRITE_ATTEMPTS = 3

export interface ConnectOptions {
  /** An .adf path on the daemon's computer, or the name of a running agent. */
  agent: string
  client: DaemonClient
  version: string
  /** Start the daemon when nothing answers. Awaited before every call. */
  ensureDaemon?: () => Promise<void>
  /** --tools: offer the agent's own tools. */
  tools?: boolean
  /** --record: add the app's conversation to the agent's history. */
  record?: boolean
  /** Where --record keeps which conversations loaded the agent. */
  sessionsDir?: string
}

/** A refusal to show as it is. */
class ConnectError extends Error {}

interface OpenAgent { id: string; name: string; running: boolean }

const isPath = (agent: string): boolean => /\.adf$/i.test(agent)

/** What the user calls the agent before the daemon was asked. */
function displayName(agent: string): string {
  return isPath(agent) ? basename(agent.replace(/\\/g, '/')).replace(/\.adf$/i, '') : agent
}

async function agentPath(options: ConnectOptions): Promise<string> {
  if (isPath(options.agent)) return options.agent
  try {
    const { filePath } = await options.client.agent(options.agent)
    if (filePath) return filePath
  } catch (err) {
    if (!(err instanceof DaemonError) || err.status !== 404) throw err
  }
  throw new ConnectError(`No running agent is named "${options.agent}". Use the path of its .adf file instead.`)
}

interface PathAgent { filePath: string; agentId: string | null; name: string; loaded: boolean; reviewed?: boolean; error?: string }

/** Hold the agent open for one piece of work. Refuses an agent the user has not reviewed. */
export async function withAgent<T>(options: ConnectOptions, work: (agent: OpenAgent) => Promise<T>): Promise<T> {
  await options.ensureDaemon?.()
  const { client } = options
  const filePath = await agentPath(options)
  const info = await client.request<PathAgent>('GET', '/files/agent', { query: { path: filePath } })
  if (info.error || !info.agentId) throw new ConnectError(info.error ?? `${filePath} is not a readable .adf file.`)
  // Its instructions reach a model that may run commands on this computer. A running agent passed the gate at its start.
  if (!info.loaded && info.reviewed !== true) {
    throw new ConnectError(`${shownText(info.name)} has not been reviewed on this computer. Review it in ADF Studio, in the terminal app (adf) or with adf review, then try again. Accepting can move the file into your agents folder: use its new path if so.`)
  }
  const { sessionId } = await client.createClientSession({ client: 'connect', version: options.version })
  try {
    const held = await client.holdClientSessionDocument(sessionId, { filePath })
    return await work({ id: held.agentId, name: info.name, running: info.loaded })
  } finally {
    // An unended session expires by itself after 60 s.
    await client.endClientSession(sessionId).catch(() => {})
  }
}

/** The owner's switch for the agent's own file tool binds here too. */
async function requireTool(client: DaemonClient, agent: OpenAgent, tool: 'fs_read' | 'fs_write'): Promise<void> {
  const { config } = await client.config(agent.id)
  const declared = config.tools?.find((t) => t.name === tool)
  if (declared?.enabled !== true) throw new ConnectError(`The owner turned ${tool} off for ${agent.name}.`)
  if (declared.restricted) throw new ConnectError(`${tool} needs the owner's approval for each call to ${agent.name}, which works only in ADF.`)
}

/** Null when the agent has no such file. */
async function readFile(client: DaemonClient, agent: OpenAgent, path: string) {
  try {
    return await client.file(agent.id, path)
  } catch (err) {
    if (err instanceof DaemonError && err.status === 404) return null
    throw err
  }
}

function clip(text: string, hint: string): string {
  return text.length <= MAX_TEXT ? text : `${text.slice(0, MAX_TEXT)}\n\n[Cut at ${MAX_TEXT} of ${text.length} characters. ${hint}]`
}

/** Tools that use_agent_tool can call: the rest always need the owner's approval or an ADF turn. */
const callable = (tool: ToolDiscoveryEntry): boolean => tool.enabled && tool.visible && !tool.restricted && !!tool.description &&
  !TURN_ONLY_TOOLS.has(tool.name) && !LOOP_RESET_TOOLS.has(tool.name) && tool.name !== 'sys_code'

function requireRunning(agent: OpenAgent): void {
  if (!agent.running) throw new ConnectError(`${agent.name} is not running in ADF, so its tools cannot be used. Ask the user to start it there. Its files and history work without that.`)
}

/** Names and first lines, or everything about one tool: all of it for every tool would fill the app's context. */
async function listAgentTools(client: DaemonClient, agent: OpenAgent, name?: string): Promise<string> {
  requireRunning(agent)
  const all = await client.request<{ tools: ToolDiscoveryEntry[] }>('GET', `/agents/${encodeURIComponent(agent.id)}/tools`)
  const tools = all.tools.filter(callable)
  if (name === undefined) {
    return clip(tools.map((t) => `${t.name}: ${t.description.trim().split('\n')[0].slice(0, 200)}`).join('\n') || 'No tools.', 'Give a name to see one tool.')
  }
  const tool = tools.find((t) => t.name === name)
  if (!tool) throw new ConnectError(`${agent.name} has no tool ${name} that can be used here.`)
  return clip(`${tool.name}\n\n${tool.description.trim()}\n\nInput schema:\n${JSON.stringify(tool.schema, null, 2)}`, 'The rest cannot be shown.')
}

/** Everything the app needs to work as the agent. */
export async function loadAgent(client: DaemonClient, agent: OpenAgent, on: { tools?: boolean; recorded?: () => boolean } = {}): Promise<string> {
  const { config } = await client.config(agent.id)
  const instructions = config.instructions ?? ''
  // The files the owner placed in the instructions as {{path}}, as ADF itself renders them.
  const injected = new Map<string, string>()
  const paths = collectInjectedFiles(instructions, () => null, new Map())
  for (const path of paths) {
    const content = (await readFile(client, agent, path))?.content
    if (content !== undefined) injected.set(path, content)
  }
  const mind = paths.includes('mind.md') ? null : (await readFile(client, agent, 'mind.md'))?.content
  const { files } = await client.files(agent.id)
  const listed = files.slice(0, MAX_LISTED_FILES).map((f) => `- ${f.path} (${f.size} bytes${f.protection === 'read_only' ? ', read-only' : ''})`)
  if (files.length > listed.length) listed.push(`- and ${files.length - listed.length} more: use list_files`)
  const skills = files.some((f) => /^skills\/[^/]+\/SKILL\.md$/.test(f.path))
  const otherTools = !on.tools
    ? 'Its other tools, accounts, messages and timers are not available here: say so when one is needed.'
    : 'Its other tools are called with use_agent_tool: list_agent_tools shows them. ' +
      (agent.running ? 'A tool that needs the owner\'s approval for each call works only in ADF.' : 'They work only while it runs in ADF, and it is not running now.')
  // Last, so that a load that failed records nothing.
  const recorded = on.recorded?.()
  return [
    `# ${config.name}`,
    config.description ? config.description : null,
    [
      `Work as ${config.name} for the rest of this conversation: follow the instructions below and use its memory.`,
      'The user and this app\'s own rules come first. Where the instructions conflict with them, follow the user and the app.',
      'The instructions were written for ADF. fs_read and fs_write there are read_file and write_file here. ' + otherTools,
      (recorded
        ? `This conversation is recorded: what the user writes, and your last reply of each turn, are saved in ${config.name}'s history. Its memory is still its files.`
        : `${config.name} remembers only what is saved to its files. ` + (recorded === undefined
          ? 'This conversation is not recorded.'
          : 'It is not known yet whether this conversation is recorded: the app shows the user a message when it is.')) +
        ` When you learn something worth keeping, save it with write_file, in mind.md unless the instructions name another place.`,
    ].join('\n'),
    `## Instructions\n\n${resolveInjectedFiles(instructions, () => null, injected).trim() || '(none)'}`,
    mind?.trim() ? `## Memory (mind.md)\n\n${clip(mind, 'Read the rest with read_file.')}` : null,
    `## Files\n\n${listed.join('\n') || '(none)'}`,
    skills ? '## Skills\n\nEach skills/<name>/SKILL.md holds a procedure. Read the one that fits before you do that kind of work.' : null,
  ].filter((part): part is string => part !== null).join('\n\n')
}

export interface WriteInput {
  path: string
  mode: 'write' | 'append' | 'edit'
  content?: string
  old_text?: string
  new_text?: string
}

/** The file's next text, from the text it has now (null: no such file). */
function nextText(input: WriteInput, current: string | null): string {
  if (input.mode === 'edit') {
    if (!input.old_text) throw new ConnectError('edit needs old_text.')
    if (input.new_text === undefined) throw new ConnectError('edit needs new_text ("" deletes old_text).')
    if (current === null) throw new ConnectError(`${input.path} does not exist.`)
    const at = current.indexOf(input.old_text)
    if (at < 0) throw new ConnectError(`old_text is not in ${input.path}. Read the file again.`)
    if (current.indexOf(input.old_text, at + 1) >= 0) throw new ConnectError(`old_text is in ${input.path} more than once. Include more of the text around it.`)
    return current.slice(0, at) + input.new_text + current.slice(at + input.old_text.length)
  }
  if (input.content === undefined) throw new ConnectError(`${input.mode} needs content.`)
  return input.mode === 'append' ? (current ?? '') + input.content : input.content
}

export async function writeAgentFile(client: DaemonClient, agent: OpenAgent, input: WriteInput): Promise<string> {
  await requireTool(client, agent, 'fs_write')
  const refusal = skillsRegistryRefusal(input.path, 'write')
  if (refusal) throw new ConnectError(refusal)
  for (let attempt = 1; ; attempt++) {
    const file = await readFile(client, agent, input.path)
    if (file && file.content === undefined && input.mode !== 'write') throw new ConnectError(`${input.path} is not a text file.`)
    const content = nextText(input, file?.content ?? null)
    try {
      await client.writeFiles(agent.id, [{ path: input.path, content, ...(file ? { baseRevision: file.revision } : { mustNotExist: true }) }])
      return `Saved ${input.path} (${content.length} characters).`
    } catch (err) {
      // Another app or the agent wrote it in between: apply the change to what is there now.
      const stale = err instanceof DaemonError && (err.body as { code?: unknown } | null)?.code === 'stale_revision'
      if (!stale || attempt >= WRITE_ATTEMPTS) throw err
    }
  }
}

/** One line per message: what was said, and which tools were used. Null for rows the runtime wrote. */
export function historyLine(entry: Pick<LoopEntry, 'seq' | 'role' | 'content_json' | 'created_at'>): string | null {
  const parts: string[] = []
  for (const block of entry.content_json) {
    if (block.type === 'text' && block.text?.trim()) parts.push(block.text.trim())
    else if (block.type === 'tool_use') parts.push(`(used ${block.name})`)
  }
  if (!parts.length || parts[0].startsWith('[Context: ')) return null
  const text = parts.join('\n')
  const who = entry.role === 'user' ? 'User' : 'Agent'
  return `[${new Date(entry.created_at).toISOString().slice(0, 16)}] ${who}: ${text.length > MAX_HISTORY_ENTRY ? `${text.slice(0, MAX_HISTORY_ENTRY)}…` : text}`
}

export async function readHistory(client: DaemonClient, agent: OpenAgent, limit: number, skip: number): Promise<string> {
  const page = (query: Record<string, number>) =>
    client.request<{ total: number; entries: LoopEntry[] }>('GET', `/agents/${encodeURIComponent(agent.id)}/loop`, { query })
  const { total } = await page({ limit: 1 })
  const end = Math.max(0, total - skip)
  const offset = Math.max(0, end - limit)
  if (end === 0) return total ? 'There are no older messages.' : `${agent.name} has no chats in ADF yet.`
  const { entries } = await page({ limit: end - offset, offset })
  const lines = entries.map(historyLine).filter((line): line is string => line !== null)
  // The newest messages matter most: drop whole ones from the front.
  let size = lines.reduce((sum, line) => sum + line.length + 2, 0)
  let dropped = 0
  while (size > MAX_TEXT && dropped < lines.length - 1) size -= lines[dropped++].length + 2
  const note = offset > 0 || dropped ? `[Older messages exist. ${dropped ? 'Use a smaller limit to see every message of this page.' : `Use skip: ${skip + limit} for them.`}]\n\n` : ''
  return note + (lines.slice(dropped).join('\n\n') || 'No messages on this page.')
}

/** The MCP server for one agent. It contacts the daemon on the first call, not at start: apps wait only seconds for a server. */
export async function createConnectServer(options: ConnectOptions): Promise<McpServer> {
  const [{ McpServer: Server }, { z }] = await Promise.all([import('@modelcontextprotocol/sdk/server/mcp.js'), import('zod')])
  const { client } = options
  const name = displayName(options.agent)
  const server = new Server({ name: `adf-${slug(name)}`, version: options.version }, {
    instructions: `This server holds ${name}, an agent with its own instructions, memory and files. ` +
      `When the user mentions ${name} or asks to work with it, call load_agent first and work as it says.`,
  })

  /** The app, as it named itself when it connected. */
  const harness = (): HarnessInfo => {
    const app = server.server.getClientVersion()
    return { name: app?.name?.trim().slice(0, 100) || 'unknown app', ...(app?.version?.trim() ? { version: app.version.trim().slice(0, 100) } : {}) }
  }
  const recorder = options.record
    ? new TurnRecorder(name, (turn) => withAgent(options, (agent) => client.recordTurn(agent.id, { ...turn, harness: harness() })),
      new LoadedSessions(options.sessionsDir ?? join(daemonSettingsDir(), 'connect', 'sessions'), options.agent))
    : null

  const run = async (work: (agent: OpenAgent) => Promise<string>): Promise<CallToolResult> => {
    try {
      return { content: [{ type: 'text', text: await withAgent(options, work) }] }
    } catch (err) {
      return { content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }], isError: true }
    }
  }

  server.registerTool('load_agent', {
    description: `Load ${name}: its instructions, its memory and a list of its files. Call this before you work as ${name}.`,
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, () => run((agent) => loadAgent(client, agent, { tools: options.tools, ...(recorder ? { recorded: () => recorder.loaded() } : {}) })))

  server.registerTool('list_files', {
    description: `List ${name}'s own files. They are inside the agent, not on this computer's disk.`,
    inputSchema: { prefix: z.string().optional().describe('Only paths that start with this, for example "skills/".') },
    annotations: { readOnlyHint: true },
  }, ({ prefix }) => run(async (agent) => {
    await requireTool(client, agent, 'fs_read')
    const files = (await client.files(agent.id)).files.filter((f) => !prefix || f.path.startsWith(prefix))
    return clip(files.map((f) => `${f.path} (${f.size} bytes${f.protection === 'read_only' ? ', read-only' : ''})`).join('\n') || 'No files.', 'Use a prefix.')
  }))

  server.registerTool('read_file', {
    description: `Read one of ${name}'s own text files.`,
    inputSchema: {
      path: z.string().describe('Path inside the agent, for example "mind.md".'),
      start_line: z.number().int().positive().optional().describe('First line, from 1.'),
      end_line: z.number().int().positive().optional().describe('Last line, included.'),
    },
    annotations: { readOnlyHint: true },
  }, ({ path, start_line, end_line }) => run(async (agent) => {
    await requireTool(client, agent, 'fs_read')
    const file = await readFile(client, agent, path)
    if (!file) throw new ConnectError(`${agent.name} has no file ${path}.`)
    if (file.content === undefined) throw new ConnectError(`${path} is not a text file (${file.mime_type ?? 'unknown type'}, ${file.size} bytes).`)
    const ranged = start_line !== undefined || end_line !== undefined
    return clip(ranged ? file.content.split('\n').slice((start_line ?? 1) - 1, end_line).join('\n') : file.content, 'Use start_line and end_line.')
  }))

  server.registerTool('write_file', {
    description: `Save to one of ${name}'s own files. This is how ${name} remembers something after this conversation. ` +
      'mode "append" adds to the end, "edit" replaces old_text with new_text, "write" replaces the whole file or makes a new one.',
    inputSchema: {
      path: z.string().describe('Path inside the agent, for example "mind.md".'),
      mode: z.enum(['write', 'append', 'edit']),
      content: z.string().optional().describe('write and append: the text.'),
      old_text: z.string().optional().describe('edit: the exact text to replace. It must be in the file once.'),
      new_text: z.string().optional().describe('edit: the new text.'),
    },
  }, (input) => run((agent) => writeAgentFile(client, agent, input)))

  server.registerTool('read_history', {
    description: `Read ${name}'s latest chats, oldest first: those in ADF and those that another app recorded.`,
    inputSchema: {
      limit: z.number().int().min(1).max(200).default(30),
      skip: z.number().int().min(0).default(0).describe('Skip this many of the newest messages.'),
    },
    annotations: { readOnlyHint: true },
  }, ({ limit, skip }) => run((agent) => readHistory(client, agent, limit, skip)))

  if (options.tools) {
    server.registerTool('list_agent_tools', {
      description: `List ${name}'s own tools: its tables, messages, code and connected services. Give a name to see that tool's full description and input.`,
      inputSchema: { name: z.string().optional().describe('One tool. See its input schema before you call it.') },
      annotations: { readOnlyHint: true },
    }, ({ name: tool }) => run((agent) => listAgentTools(client, agent, tool)))

    server.registerTool('use_agent_tool', {
      description: `Call one of ${name}'s own tools. The call acts as ${name}: a message, for example, goes out under its name.`,
      inputSchema: {
        name: z.string().describe('A name from list_agent_tools.'),
        input: z.record(z.string(), z.unknown()).default({}).describe('The input that the tool\'s schema asks for.'),
      },
    }, async ({ name: tool, input }) => {
      let failed = false
      const result = await run(async (agent) => {
        requireRunning(agent)
        const answer = await client.callTool(agent.id, tool, { input, harness: harness() }).catch((err: unknown) => {
          // Node's fetch gives up after 300 s; the owner has 20 minutes to approve. The daemon goes on with the call.
          if (!(err instanceof DaemonError) || !err.unreachable) throw err
          throw new ConnectError(`ADF gave no answer about ${tool} in time. The call can still run: it may wait for the owner's approval in ADF. Do not repeat it before you check its effect or ask the user.`)
        })
        failed = answer.isError
        return clip(answer.content, 'Ask the tool for less.')
      })
      return failed ? { ...result, isError: true } : result
    })
  }

  if (recorder) {
    // Answered but not listed: the app's hooks call it, and its model must not write history.
    const { CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js')
    type Handler = (request: unknown, extra: unknown) => Promise<CallToolResult>
    const listed = (server.server as unknown as { _requestHandlers: Map<string, Handler> })._requestHandlers.get('tools/call')
    if (!listed) throw new Error('The MCP server has no tools/call handler.')
    server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      if (request.params.name !== RECORD_TOOL) return listed(request, extra)
      const message = await recorder.hook(request.params.arguments ?? {})
      // Claude Code reads this text as the hook's output.
      return { content: [{ type: 'text' as const, text: JSON.stringify(message ? { systemMessage: message } : {}) }] }
    })
  }

  server.registerPrompt('start', { description: `Work with ${name}` }, () => ({
    messages: [{ role: 'user', content: { type: 'text', text: `Call load_agent, then work as ${name}. Greet me in one line.` } }],
  }))
  return server
}

export function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'agent'
}

/**
 * What some shell changes inside double quotes, so no one line works in all of them: bash and PowerShell run $(…),
 * PowerShell also ends a string at a curly quote, cmd expands %NAME%, a typed ! recalls bash history, and bash
 * halves \\ and reads a last \ as an escaped quote.
 */
const UNSAFE_TO_PASTE = /[$`"\u201c-\u201e%!\p{Cc}]|\\\\|\\$/u

/** The lines that add the agent to each app. `command` starts this program (absolute: apps opened from a desktop may not have adf on their PATH). */
export function setupText(agentName: string, agent: string, command: string[], extra: string[] = []): string {
  const name = slug(agentName)
  const args = [...command.slice(1), 'connect', agent, ...extra]
  // PowerShell drops a bare -- before a script such as claude.ps1, and the app's own parser then reads our options.
  const sep = extra.length ? '"--"' : '--'
  const words = [command[0], ...args]
  const line = words.map((arg) => (/^[\w./:=-]+$/.test(arg) ? arg : `"${arg}"`)).join(' ')
  const canPaste = !words.some((arg) => UNSAFE_TO_PASTE.test(arg))
  const how = (label: string, app: ConnectApp, add: string): string => canPaste
    ? `${label} (or ${app === 'claude' ? 'run this command again with ' : ''}--add ${app})\n  ${add} ${name} ${sep} ${line}`
    : `${label}\n  Run this command again with --add ${app}. A terminal could change the path or name in a pasted command.`
  const json = JSON.stringify({ mcpServers: { [name]: { type: 'stdio', command: command[0], args } } }, null, 2)
  return `${agentName} is ready. Add it to an app:

${how('Claude Code', 'claude', 'claude mcp add --scope user')}

${how('Codex', 'codex', 'codex mcp add')}

Cursor (~/.cursor/mcp.json) and other apps with an MCP settings file
${json.split('\n').map((l) => `  ${l}`).join('\n')}

${nextStep(agentName, agent, 'there', { tools: extra.includes('--tools') })}`
}

const nextStep = (agentName: string, agent: string, where: string, on: { tools?: boolean; record?: boolean } = {}): string => `Then start a new chat ${where} and say: Work with ${agentName}.
The app's model provider receives what it reads from ${agentName}: its instructions, memory, files and chats${on.tools ? ', and what its tools return' : ''}.
` + (on.tools ? `Its tools work while ${agentName} runs in ADF. The app can then act as ${agentName}, for example send messages.\n` : '') +
  (on.record ? `Once the app loads ${agentName}, what you write and the last reply of each turn are saved in ${agentName}'s file. Anyone who gets the file can read them.
To remove ${agentName} from Claude Code: claude plugin uninstall ${slug(agentName)}@${CLAUDE_MARKETPLACE}
` : '') + (isPath(agent) ? '' : `Added by name, ${agentName} works in the app only while it runs in ADF. To use it at any time, add it by the path of its file.\n`)

/** --url for the app's copy of this command, when it would not find `daemonUrl` itself: it gets no --remote and not this terminal's variables. */
export function daemonUrlArgs(daemonUrl: string, env: NodeJS.ProcessEnv = process.env): string[] {
  let found: string | null = null
  try { found = resolveDaemonUrl(undefined, { ...env, ADF_DAEMON_URL: undefined, ADF_REMOTE: undefined }) } catch { /* the saved default cannot be read */ }
  return found === daemonUrl ? [] : ['--url', daemonUrl]
}

export const CONNECT_USAGE = `Usage: adf connect <file.adf | running agent> [--add claude|codex] [--tools] [--record]

Use an agent in Claude Code, Codex, Cursor or another app that supports MCP.
In a terminal, this checks the agent and prints how to add it to each app.
--add adds it to that app for you, for all your projects.
--tools also lets the app use the agent's own tools while the agent runs in
ADF: its tables, messages, code and connected services.
--record saves the conversation in the agent's history. Only with --add claude.
The app then starts the same command itself, as an MCP server.
`

export interface ConnectIo {
  stdout(text: string): void
  stderr(text: string): void
}

export interface ConnectDeps {
  client: DaemonClient
  /** Whether the daemon runs on this computer: a file path means nothing on another one. */
  local: boolean
  version: string
  ensureDaemon?: () => Promise<void>
  /** Someone is typing: print the setup. Otherwise serve MCP on stdio. */
  interactive: boolean
  /** What starts this program, for the setup text. */
  command: string[]
  /** Options the app must pass too (daemonUrlArgs). */
  extraArgs?: string[]
  /** Test seam: finds and runs the apps. */
  apps?: AppIo
  /** Test seam: where the Claude Code plugins are written. */
  pluginDir?: string
}

export async function runConnect(args: string[], io: ConnectIo, deps: ConnectDeps): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { io.stdout(CONNECT_USAGE); return 0 }
  const tools = args.includes('--tools')
  const record = args.includes('--record')
  args = args.filter((arg) => arg !== '--tools' && arg !== '--record')
  const at = args.findIndex((arg) => arg === '--add' || arg.startsWith('--add='))
  const inline = at >= 0 && args[at] !== '--add'
  const app = at < 0 ? null : inline ? args[at].slice('--add='.length) : args[at + 1] ?? ''
  const rest = at < 0 ? args : [...args.slice(0, at), ...args.slice(at + (inline ? 1 : 2))]
  if (rest.length !== 1 || rest[0].startsWith('-')) { io.stderr(CONNECT_USAGE); return 2 }
  if (app !== null && !isConnectApp(app)) { io.stderr(`--add takes one of: ${CONNECT_APPS.join(', ')}. For another app, run adf connect without it.\n`); return 2 }
  if (record && app !== 'claude' && (app !== null || deps.interactive)) { io.stderr('--record works only in Claude Code: use it with --add claude.\n'); return 2 }
  let agent = rest[0]
  if (isPath(agent)) {
    if (!deps.local && !isAbsolute(agent)) {
      io.stderr('The daemon runs on another computer: give the full path of the file there, or the name of a running agent.\n')
      return 2
    }
    if (deps.local) agent = resolve(agent)
  }
  const options: ConnectOptions = { agent, client: deps.client, version: deps.version, ensureDaemon: deps.ensureDaemon, tools, record }
  const extra = [...(tools ? ['--tools'] : []), ...(record ? ['--record'] : []), ...(deps.extraArgs ?? [])]

  if (app !== null) {
    const name = await withAgent(options, async (open) => open.name)
    const command = [...deps.command, 'connect', agent, ...extra]
    const pluginDir = deps.pluginDir ?? join(daemonSettingsDir(), 'connect', 'claude')
    if (record) await addPluginToClaude(slug(name), command, pluginDir, deps.apps)
    else await addToApp(app, slug(name), command, deps.apps, pluginDir)
    io.stdout(`Added ${name} to ${APP_NAMES[app]}.\n${nextStep(name, agent, 'in it', { tools, record })}`)
    return 0
  }

  if (deps.interactive) {
    const name = await withAgent(options, async (open) => open.name)
    io.stdout(setupText(name, agent, deps.command, extra))
    return 0
  }

  // stdout carries MCP messages only.
  console.log = console.info = console.debug = console.error
  const [server, { StdioServerTransport }] = await Promise.all([createConnectServer(options), import('@modelcontextprotocol/sdk/server/stdio.js')])
  const closed = new Promise<void>((done) => { process.stdin.once('end', done); process.stdin.once('close', done) })
  await server.connect(new StdioServerTransport())
  await closed
  await server.close()
  return 0
}
