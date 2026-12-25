/**
 * MCP commands: mcp --list, mcp <server> <tool>
 */

import type { CommandHandler, CommandContext, CommandResult } from './types'
import { ok, err } from './types'
import { evaluateToolNames, enforceToolGate, notifyToolCallObservers } from '../executor/preflight'

/** Coerce a shell flag value (string | boolean | string[]) to the param's
 *  declared JSON-schema type, so MCP servers get numbers/booleans/objects
 *  instead of the shell's default strings. Unknown/absent type → pass through. */
function coerceFlag(value: unknown, type?: string): unknown {
  if (typeof value !== 'string') return value // already boolean or array
  switch (type) {
    case 'number':
    case 'integer': {
      const n = Number(value)
      return Number.isNaN(n) ? value : n
    }
    case 'boolean':
      return value === 'true' ? true : value === 'false' ? false : value
    case 'object':
    case 'array':
      try { return JSON.parse(value) } catch { return value }
    default:
      return value
  }
}

/** Choose which param piped stdin should fill: a common text-param name the
 *  tool declares, else the first required string param, else 'content'. */
function pickStdinParam(props: Record<string, { type?: string }>, required: string[]): string {
  for (const name of ['content', 'text', 'body', 'message', 'prompt', 'query', 'input', 'sql']) {
    if (name in props) return name
  }
  const firstRequiredString = required.find(r => props[r]?.type === 'string' || props[r]?.type === undefined)
  return firstRequiredString ?? 'content'
}

const mcpHandler: CommandHandler = {
  name: 'mcp',
  summary: 'MCP tool discovery and invocation',
  helpText: [
    'mcp --list                         List MCP servers',
    'mcp <server> --list                List tools on server',
    'mcp <server> <tool> -h             Show tool schema',
    'mcp <server> <tool> [--flags]      Invoke tool with args',
    '',
    'Examples:',
    '  mcp github create_issue --title "Bug" --body "Details"',
    '  cat data.md | mcp slack send_message --channel "#reports"',
  ].join('\n'),
  category: 'mcp',
  // resolvedTools stays [] and there is NO resolveToolsFromArgs: the server/
  // tool names are only known after arg resolution (they may be quoted, a
  // variable, or a substitution), so the executor's static pre-gate cannot see
  // the real tool. mcp self-gates on the resolved tool name below instead —
  // static resolution here would let `mcp "github" create_issue` be gated as a
  // different/phantom tool while the real restricted one runs.
  resolvedTools: [],

  async execute(ctx: CommandContext): Promise<CommandResult> {
    // mcp --list — list servers
    if (ctx.flags.list !== undefined && ctx.args.length === 0) {
      return listServers(ctx)
    }

    if (ctx.args.length === 0) return err('mcp: usage: mcp <server> <tool> [--flags]')

    const server = ctx.args[0]

    // mcp <server> --list — list tools on server
    if (ctx.flags.list !== undefined) {
      return listServerTools(server, ctx)
    }

    if (ctx.args.length < 2) return err(`mcp: usage: mcp ${server} <tool> [--flags]`)

    const tool = ctx.args[1]
    const mcpToolName = `mcp_${server}_${tool}`

    // mcp <server> <tool> -h — show tool help/schema
    if (ctx.flags.h !== undefined || ctx.flags.help !== undefined) {
      return showToolHelp(mcpToolName, ctx)
    }

    // Gate on the RESOLVED tool name (the static pre-gate can't see it). This
    // is the sole permission check for mcp invocations. on_tool_call observers
    // for the resolved name fire after execution, below.
    let observed: string[] = []
    if (ctx.gate) {
      const evalr = evaluateToolNames([mcpToolName], ctx.config)
      const blocked = await enforceToolGate(evalr, ctx.gate, ctx.config, ctx.gate.command ?? `mcp ${server} ${tool}`)
      if (blocked) return blocked
      ctx.grant?.cleared.add(mcpToolName)
      observed = evalr.intercepted
    }

    // Resolve the tool's real JSON-schema so we can coerce flag values to their
    // declared types (MCP servers expect numbers/booleans/objects, not the
    // shell's all-string flags) and route stdin to the correct param.
    const schema = ctx.toolRegistry.get(mcpToolName)?.toProviderFormat().input_schema as
      | { properties?: Record<string, { type?: string }>; required?: string[] }
      | undefined
    const props = schema?.properties ?? {}

    // Build args from remaining flags. Strip underscore-prefixed keys so the
    // agent can't forge cross-cutting params (e.g. _authorized, _full).
    const toolArgs: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(ctx.flags)) {
      if (key === 'h' || key === 'help' || key === 'list' || key.startsWith('_')) continue
      toolArgs[key] = coerceFlag(value, props[key]?.type)
    }

    // Route piped stdin to the tool's actual primary text param (not a
    // hard-coded 'content', which many tools don't have — stdin was silently
    // dropped). Prefer a common text-param name the tool declares, else the
    // first required string param, else fall back to 'content'.
    if (ctx.stdin) {
      const target = pickStdinParam(props, schema?.required ?? [])
      if (!(target in toolArgs)) toolArgs[target] = ctx.stdin
    }

    const result = await ctx.toolRegistry.executeTool(mcpToolName, toolArgs, ctx.workspace)
    if (ctx.gate) notifyToolCallObservers(observed, ctx.gate, ctx.config, ctx.gate.command ?? `mcp ${server} ${tool}`)
    if (result.isError) return err(`mcp ${server} ${tool}: ${result.content}`)
    return ok(result.content)
  }
}

function listServers(ctx: CommandContext): CommandResult {
  // List all tools starting with mcp_ and extract server names
  const allTools = ctx.toolRegistry.getAll()
  const servers = new Set<string>()
  for (const tool of allTools) {
    if (tool.name.startsWith('mcp_')) {
      const parts = tool.name.split('_')
      if (parts.length >= 3) {
        servers.add(parts[1])
      }
    }
  }
  if (servers.size === 0) return ok('No MCP servers connected.')
  return ok([...servers].sort().join('\n'))
}

function listServerTools(server: string, ctx: CommandContext): CommandResult {
  const allTools = ctx.toolRegistry.getAll()
  const prefix = `mcp_${server}_`
  const tools = allTools
    .filter(t => t.name.startsWith(prefix))
    .map(t => {
      const toolName = t.name.slice(prefix.length)
      return `${toolName.padEnd(30)} ${t.description.slice(0, 60)}`
    })

  if (tools.length === 0) return ok(`No tools found for server: ${server}`)
  return ok(tools.join('\n'))
}

function showToolHelp(mcpToolName: string, ctx: CommandContext): CommandResult {
  const tool = ctx.toolRegistry.get(mcpToolName)
  if (!tool) return err(`Unknown MCP tool: ${mcpToolName}`)

  const schema = tool.toProviderFormat()
  const lines = [
    schema.description || '(no description)',
    '',
    'Parameters:',
  ]

  const inputSchema = schema.input_schema as Record<string, unknown>
  const props = (inputSchema.properties ?? {}) as Record<string, Record<string, unknown>>
  const required = new Set((inputSchema.required ?? []) as string[])

  for (const [name, prop] of Object.entries(props)) {
    const req = required.has(name) ? ' (required)' : ''
    const desc = (prop.description as string) ?? ''
    lines.push(`  --${name.padEnd(20)} ${prop.type ?? 'any'}${req} ${desc}`)
  }

  return ok(lines.join('\n'))
}

export const mcpHandlers: CommandHandler[] = [mcpHandler]
