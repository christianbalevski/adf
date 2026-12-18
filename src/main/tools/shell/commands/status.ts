/**
 * Status and builtin commands: ps, kill, wait, whoami, config, status, state,
 * env, export, pwd, date, true, false, sleep
 */

import type { CommandHandler, CommandContext, CommandResult } from './types'
import { ok, err } from './types'
import type { ArgumentNode } from '../parser/ast'
// Relative, not the @shared alias: this is a VALUE import, and the alias is
// only resolved by the bundler — other command modules (meta.ts) do the same.
import { SETTABLE_STATES } from '../../../../shared/types/adf-v02.types'
import { isCodeForbiddenIdentityWrite, isReservedMcpRuntimePurpose, mcpRuntimeIdentityAccess } from '../../../adf/adf-workspace'
import { summarizeLoopUsage } from '../../../runtime/loop-usage'

/** Statically resolve an argument to its literal string, or null when it
 *  depends on runtime state (variables, substitutions). */
function staticArgValue(arg: ArgumentNode | undefined): string | null {
  if (!arg) return null
  if (arg.type === 'literal') return arg.value
  if (arg.type === 'quoted') {
    let out = ''
    for (const part of arg.parts) {
      const v = staticArgValue(part)
      if (v === null) return null
      out += v
    }
    return out
  }
  return null
}

const psHandler: CommandHandler = {
  name: 'ps',
  summary: 'List tasks',
  helpText: [
    'ps                   List pending/running tasks',
    'ps --all             List all tasks (including completed)',
  ].join('\n'),
  category: 'process',
  resolvedTools: ['db_query'],

  async execute(ctx: CommandContext): Promise<CommandResult> {
    const all = !!ctx.flags.all
    const sql = all
      ? 'SELECT id, tool, status, origin, created_at FROM adf_tasks ORDER BY created_at DESC'
      : "SELECT id, tool, status, origin, created_at FROM adf_tasks WHERE status IN ('pending', 'running') ORDER BY created_at DESC"

    const result = await ctx.toolRegistry.executeTool('db_query', { sql }, ctx.workspace)
    if (result.isError) return err(`ps: ${result.content}`)
    return ok(result.content || 'No tasks.')
  }
}

const killHandler: CommandHandler = {
  name: 'kill',
  summary: 'Cancel a task',
  helpText: 'kill <task_id>       Cancel a pending/running task and stop its run',
  category: 'process',
  // Your own tasks: cancelling one needs no tool beyond the shell.
  resolvedTools: [],

  async execute(ctx: CommandContext): Promise<CommandResult> {
    if (ctx.args.length === 0) return err('kill: missing task ID')
    const taskId = ctx.args[0]
    if (ctx.workspace.cancelTask(taskId)) {
      // A running task reads cancelled only once its run has returned.
      return ok(ctx.workspace.getTask(taskId)?.status === 'cancelled'
        ? `Task ${taskId} cancelled.`
        : `Task ${taskId} is stopping; it reads cancelled once its run has returned.`)
    }
    const status = ctx.workspace.getTask(taskId)?.status
    if (!status) return err(`kill: no task ${taskId} (list tasks with ps)`)
    if (status === 'running') return err(`kill: task ${taskId} runs inside a turn; interrupt the turn to stop it`)
    if (status === 'pending_approval') {
      return err(`kill: task ${taskId} is awaiting approval; withdraw it from code with adf.task_resolve({ task_id: '${taskId}', action: 'deny' })`)
    }
    return err(`kill: task ${taskId} is ${status}; only pending or running tasks can be cancelled`)
  }
}

const waitHandler: CommandHandler = {
  name: 'wait',
  summary: 'Wait for a task to complete',
  helpText: 'wait <task_id>       Block until task reaches terminal state',
  category: 'process',
  resolvedTools: ['db_query'],

  async execute(ctx: CommandContext): Promise<CommandResult> {
    if (ctx.args.length === 0) return err('wait: missing task ID')
    const taskId = ctx.args[0]
    const maxWait = 30_000
    const start = Date.now()
    const pollInterval = 500

    while (Date.now() - start < maxWait) {
      const result = await ctx.toolRegistry.executeTool('db_query', {
        sql: `SELECT status FROM adf_tasks WHERE id = ?`,
        params: [taskId]
      }, ctx.workspace)
      if (result.isError) return err(`wait: ${result.content}`)

      try {
        const parsed = JSON.parse(result.content)
        const rows = Array.isArray(parsed) ? parsed : parsed?.rows ?? []
        if (rows.length > 0) {
          const status = rows[0]?.status ?? rows[0]
          if (status === 'completed' || status === 'failed' || status === 'cancelled') {
            return ok(`Task ${taskId}: ${status}`)
          }
        }
      } catch {
        // Try plain text match
        if (result.content.includes('completed') || result.content.includes('failed') || result.content.includes('cancelled')) {
          return ok(result.content)
        }
      }

      await new Promise(resolve => setTimeout(resolve, pollInterval))
    }

    return err(`wait: timed out after ${maxWait / 1000}s`)
  }
}

const whoamiHandler: CommandHandler = {
  name: 'whoami',
  summary: 'Show agent identity',
  helpText: 'whoami               Display name, DID, state, description, owner',
  category: 'identity',
  resolvedTools: [],

  async execute(ctx: CommandContext): Promise<CommandResult> {
    const config = ctx.config
    const lines = [
      `Name:        ${config.name ?? 'unknown'}`,
      `State:       ${config.state ?? 'unknown'}`,
      `Description: ${config.description ?? ''}`,
    ]

    // Try to get DID from identity
    try {
      const did = ctx.env.resolve('AGENT_DID')
      if (did) lines.splice(1, 0, `DID:         ${did}`)
    } catch { /* ignore */ }

    return ok(lines.join('\n'))
  }
}

const configHandler: CommandHandler = {
  name: 'config',
  summary: 'View or update agent config',
  helpText: [
    'config               Show full agent configuration',
    'config set <path> <value>  Update a config field',
    'config tools         List ALL tools (incl. hidden/absorbed): name, state, summary',
    'config tools <name|pattern>  Full schema(s) for matching tools — use before',
    '                     writing lambda code that calls adf.<tool>(...)',
    'config card          Show signed agent card',
    'config provider      Show LLM provider status/usage',
  ].join('\n'),
  category: 'identity',
  // Arg-dependent gating: read subcommands (bare config / tools / card /
  // provider) only need sys_get_config; only `config set` needs
  // sys_update_config. Gating reads on the write tool made `config get` exit
  // 126 whenever sys_update_config was disabled — and made
  // `config set tools.sys_update_config.enabled true` impossible to bootstrap.
  resolvedTools: [],
  resolveToolsFromArgs(args: ArgumentNode[]): string[] {
    const sub = staticArgValue(args[0])
    if (sub === 'set') return ['sys_update_config']
    // A dynamic subcommand ($VAR, $(...)) could be `set` at runtime — fail
    // closed and require both tools rather than let a write slip past the gate.
    if (sub === null && args.length > 0) return ['sys_get_config', 'sys_update_config']
    return ['sys_get_config']
  },

  async execute(ctx: CommandContext): Promise<CommandResult> {
    if (ctx.args[0] === 'tools') return configTools(ctx)
    if (ctx.args[0] === 'card' || ctx.args[0] === 'provider') {
      const section = ctx.args[0] === 'card' ? 'card' : 'provider_status'
      const result = await ctx.toolRegistry.executeTool('sys_get_config', { section }, ctx.workspace)
      if (result.isError) return err(`config: ${result.content}`)
      return ok(result.content)
    }
    if (ctx.args[0] === 'set') {
      // Malformed `set` must NOT fall through to the full config dump — the
      // gate only required sys_update_config for this subcommand.
      if (ctx.args.length < 3) return err('config: usage: config set <path> <value>')
      const path = ctx.args[1]
      let value: unknown = ctx.args[2]
      // Try to parse as JSON
      try { value = JSON.parse(ctx.args[2]) } catch { /* keep as string */ }

      const result = await ctx.toolRegistry.executeTool('sys_update_config', {
        path, value
      }, ctx.workspace)
      if (result.isError) return err(`config: ${result.content}`)
      return ok(result.content)
    }

    const result = await ctx.toolRegistry.executeTool('sys_get_config', {}, ctx.workspace)
    if (result.isError) return err(`config: ${result.content}`)
    return ok(result.content)
  }
}

/**
 * Tool discovery with progressive disclosure: bare `config tools` returns a
 * compact roster (name + state + one-line summary); `config tools <name>`
 * returns full schemas for matching tools only. Filtering happens here so
 * the full schema dump never reaches the model's context unrequested.
 */
async function configTools(ctx: CommandContext): Promise<CommandResult> {
  const result = await ctx.toolRegistry.executeTool('sys_get_config', { section: 'tools' }, ctx.workspace)
  if (result.isError) return err(`config tools: ${result.content}`)

  let tools: Array<{
    name: string
    enabled: boolean
    visible: boolean
    restricted: boolean
    source: string
    description: string
    schema: Record<string, unknown>
  }>
  try {
    tools = JSON.parse(result.content).tools ?? []
  } catch {
    return err('config tools: failed to parse tool discovery')
  }

  const query = ctx.args[1]?.toLowerCase()
  if (query) {
    const matches = tools.filter(t => t.name.toLowerCase().includes(query))
    if (matches.length === 0) return err(`config tools: no tool matching "${ctx.args[1]}"`)
    return ok(JSON.stringify(matches.map(t => ({
      name: t.name,
      enabled: t.enabled,
      visible: t.visible,
      restricted: t.restricted,
      source: t.source,
      description: t.description,
      schema: t.schema,
    })), null, 2))
  }

  const lines = tools.map(t => {
    const state = [
      t.enabled ? null : 'disabled',
      t.enabled && !t.visible ? 'hidden' : null,
      t.restricted ? 'restricted' : null,
    ].filter(Boolean).join(',')
    const summary = (t.description.split(/[.\n]/)[0] ?? '').slice(0, 80)
    return `${t.name.padEnd(28)} ${(state || 'on').padEnd(20)} ${summary}`
  })
  lines.push('')
  lines.push('`config tools <name>` for full schema — needed before calling adf.<tool>(...) from code.')
  return ok(lines.join('\n'))
}

const statusHandler: CommandHandler = {
  name: 'status',
  summary: 'Show agent status summary',
  helpText: 'status               State, model, token usage in the current loop',
  category: 'identity',
  resolvedTools: ['sys_get_config'],

  async execute(ctx: CommandContext): Promise<CommandResult> {
    const config = ctx.config
    const lines = [
      `Agent:     ${config.name ?? 'unknown'}`,
      `State:     ${config.state ?? 'unknown'}`,
      `Model:     ${config.model?.provider ?? ''}/${config.model?.model_id ?? ''}`,
      `Autonomy:  ${config.autonomous ? 'enabled' : 'disabled'}`,
    ]
    lines.push(`Tokens:    ${tokenUsageLine(ctx)}`)
    return ok(lines.join('\n'))
  }
}

/**
 * state — the shell door to sys_set_state, so a yield can be CHAINED with the
 * bookkeeping that precedes it (`meta set status done && state idle`) instead
 * of costing a second tool call.
 *
 * The transition is a side effect carried on CommandResult (end_turn +
 * target_state), not something stdout can express: the executor propagates it
 * through pipelines/chains and shell.tool.ts re-raises it as ToolResult.endTurn.
 * The turn ends when the whole invocation returns, so commands after this one
 * still run — put it last.
 */
const stateHandler: CommandHandler = {
  name: 'state',
  summary: 'Show or set your state (setting ends the turn)',
  helpText: [
    'state                Print your current state',
    'state idle           Yield; stay responsive to all triggers',
    'state hibernate      Deep idle — timers and direct messages only',
    'state off            Full shutdown — only a human brings you back',
    '',
    'Setting a state ends the turn when the whole invocation finishes, so it',
    'chains: `meta set status "shipped" && state idle`. Commands after it still',
    'run — put it last. A `state` inside $(...) is a subshell side effect and is',
    'discarded. Reading the state needs no tool; setting it needs sys_set_state.',
  ].join('\n'),
  category: 'identity',
  resolvedTools: [],
  // Bare `state` is a read off config — gating it on sys_set_state would make
  // the agent unable to see its own state whenever the tool is disabled.
  resolveToolsFromArgs(args: ArgumentNode[]): string[] {
    if (args.length === 0) return []
    const first = staticArgValue(args[0])
    if (first !== null && first.startsWith('-')) return [] // -h/--help
    return ['sys_set_state']
  },

  async execute(ctx: CommandContext): Promise<CommandResult> {
    if (ctx.args.length === 0) return ok(String(ctx.config.state ?? 'unknown'))

    const target = ctx.args[0]
    const valid = SETTABLE_STATES as readonly string[]
    if (ctx.args.length > 1 || !valid.includes(target)) {
      return err(`state: usage: state [${valid.join('|')}] — active and suspended are runtime-managed`)
    }

    const result = await ctx.toolRegistry.executeTool('sys_set_state', { state: target }, ctx.workspace)
    if (result.isError) return err(`state: ${result.content}`)
    // Only claim the turn ends if the tool actually said so — a stubbed or
    // future sys_set_state that doesn't end the turn must not be misreported.
    if (!result.endTurn) return ok(`state: ${target}`)
    return {
      exit_code: 0,
      stdout: `state: ${target} (turn ends)`,
      stderr: '',
      end_turn: true,
      target_state: target,
    }
  }
}

const envHandler: CommandHandler = {
  name: 'env',
  summary: 'List environment variables',
  helpText: 'env                  List all environment variables (sensitive values redacted)',
  category: 'identity',
  resolvedTools: [],

  async execute(ctx: CommandContext): Promise<CommandResult> {
    const vars = ctx.env.listAll()
    if (vars.length === 0) return ok('No environment variables set.')

    const lines = vars.map(v => {
      const redacted = v.source === 'identity' ? '***' : v.value
      return `${v.key}=${redacted}`
    })
    return ok(lines.join('\n'))
  }
}

const exportHandler: CommandHandler = {
  name: 'export',
  summary: 'Set an environment variable',
  helpText: [
    'export KEY=value     Write to adf_identity (plain, non-encrypted)',
    'export KEY="value"   Same with quoted value',
  ].join('\n'),
  category: 'identity',
  resolvedTools: [],

  async execute(ctx: CommandContext): Promise<CommandResult> {
    if (ctx.args.length === 0) return err('export: usage: export KEY=value')
    const assignment = ctx.args.join(' ')
    const eqIdx = assignment.indexOf('=')
    if (eqIdx <= 0) return err('export: invalid format. Use KEY=value')

    const key = assignment.slice(0, eqIdx).trim()
    let value = assignment.slice(eqIdx + 1).trim()
    // Strip surrounding quotes
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }

    // The shell is agent-driven code, so `export` must not overwrite
    // runtime-owned key material (crypto:*) or an owner-locked MCP runtime
    // identity. Reject those BEFORE touching session env, and surface the
    // rejection rather than silently "succeeding".
    const purpose = key.toLowerCase()
    if (isCodeForbiddenIdentityWrite(purpose)) {
      return err(`export: "${purpose}" is runtime-managed key material (crypto:*) and cannot be set from the shell`)
    }
    if (isReservedMcpRuntimePurpose(purpose) && !mcpRuntimeIdentityAccess(purpose).writeUnlocked) {
      return err(`export: "${purpose}" is a runtime-managed MCP identity, locked by owner policy`)
    }

    // Write to session env
    ctx.env.export(key, value)

    // Also persist to adf_identity via the code-facing sink (guard above is the
    // primary gate; the sink is defense in depth). Persistence failure is
    // non-fatal for export, as before.
    try {
      const ws = ctx.workspace as { setIdentityFromCode?: (p: string, v: string) => void; setIdentity: (p: string, v: string) => void }
      if (typeof ws.setIdentityFromCode === 'function') ws.setIdentityFromCode(purpose, value)
      else ws.setIdentity(purpose, value)
    } catch { /* identity write failure is non-fatal for export */ }

    // export is SILENT (like a real shell) — emitting `KEY=value` to stdout
    // corrupts JSON/binary pipelines that use export before a command.
    return ok('')
  }
}

const pwdHandler: CommandHandler = {
  name: 'pwd',
  summary: 'Print working directory',
  helpText: 'pwd                  Always / (VFS root)',
  category: 'identity',
  resolvedTools: [],
  async execute(_ctx: CommandContext): Promise<CommandResult> {
    return ok('/')
  }
}

const dateHandler: CommandHandler = {
  name: 'date',
  summary: 'Print current date/time',
  helpText: [
    'date                 Print current date/time (ISO 8601)',
    'date +<format>       Strftime-style: %Y, %m, %d, %H, %M, %S, %s',
  ].join('\n'),
  category: 'identity',
  resolvedTools: [],
  async execute(ctx: CommandContext): Promise<CommandResult> {
    const now = new Date()
    const fmt = ctx.args[0]
    if (fmt && fmt.startsWith('+')) {
      const pattern = fmt.slice(1)
      const pad = (n: number) => String(n).padStart(2, '0')
      const result = pattern
        .replace(/%Y/g, String(now.getFullYear()))
        .replace(/%m/g, pad(now.getMonth() + 1))
        .replace(/%d/g, pad(now.getDate()))
        .replace(/%H/g, pad(now.getHours()))
        .replace(/%M/g, pad(now.getMinutes()))
        .replace(/%S/g, pad(now.getSeconds()))
        .replace(/%s/g, String(Math.floor(now.getTime() / 1000)))
      return ok(result)
    }
    return ok(now.toISOString())
  }
}

const trueHandler: CommandHandler = {
  name: 'true',
  summary: 'Return success (exit 0)',
  helpText: 'true                 Always exits 0',
  category: 'general',
  resolvedTools: [],
  async execute(): Promise<CommandResult> {
    return { exit_code: 0, stdout: '', stderr: '' }
  }
}

const falseHandler: CommandHandler = {
  name: 'false',
  summary: 'Return failure (exit 1)',
  helpText: 'false                Always exits 1',
  category: 'general',
  resolvedTools: [],
  async execute(): Promise<CommandResult> {
    return { exit_code: 1, stdout: '', stderr: '' }
  }
}

const sleepHandler: CommandHandler = {
  name: 'sleep',
  summary: 'Pause for N seconds',
  helpText: 'sleep <seconds>      Pause execution',
  category: 'general',
  resolvedTools: [],
  async execute(ctx: CommandContext): Promise<CommandResult> {
    const secs = parseFloat(ctx.args[0] ?? '0')
    if (isNaN(secs) || secs < 0) return err('sleep: invalid duration')
    const ms = Math.min(secs * 1000, 60_000) // cap at 60s
    await new Promise(resolve => setTimeout(resolve, ms))
    return ok('')
  }
}

export const statusHandlers: CommandHandler[] = [
  psHandler, killHandler, waitHandler, whoamiHandler,
  configHandler, statusHandler, stateHandler, envHandler, exportHandler,
  pwdHandler, dateHandler, trueHandler, falseHandler, sleepHandler,
]

/**
 * Same count as the daemon's /agents/:id/usage, with the context breakdown's
 * semantics: `in` is each call's full prompt, cache included, and `cached`
 * (cache reads) is part of it, not added to it; rows the provider reported no
 * usage for are char estimates and are flagged. Loop rows only, so it resets
 * with compaction and clear, and leaves out calls that write no loop row
 * (model_invoke). Said in the line itself so it isn't read as a lifetime total.
 */
function tokenUsageLine(ctx: CommandContext): string {
  let usage: ReturnType<typeof summarizeLoopUsage>
  try {
    usage = summarizeLoopUsage(ctx.workspace.getLoopUsageRows())
  } catch {
    return 'unavailable'
  }
  if (usage.usageRows === 0) return 'none recorded in the current loop'
  const n = (v: number) => v.toLocaleString('en-US')
  const { input, output, cacheRead, total } = usage.totals
  const cached = cacheRead > 0 ? ` (${n(cacheRead)} cached)` : ''
  const estimated = usage.estimatedRows > 0 ? ` (${usage.estimatedRows} estimated)` : ''
  const calls = `${usage.usageRows} call${usage.usageRows === 1 ? '' : 's'}${estimated}`
  return `${n(total)} total: ${n(input)} in${cached}, ${n(output)} out; ${calls} in the current loop`
}
