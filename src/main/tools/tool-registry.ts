import { AsyncLocalStorage } from 'node:async_hooks'
import type { ZodTypeAny } from 'zod'
import type { ApprovalSubject, Tool, ToolCallContext } from './tool.interface'
import type { ProtectionDenial, ToolResult } from '../../shared/types/tool.types'
import type { ToolDeclaration } from '../../shared/types/adf-v02.types'
import type { AdfWorkspace } from '../adf/adf-workspace'
import { emitUmbilicalEvent } from '../runtime/emit-umbilical'
import { markActivity } from '../utils/stall-monitor'
import { jsonResultValue } from './json-result'

/** Cross-cutting flags injected by the runtime — never surfaced in tool.* payloads. */
const INTERNAL_INPUT_FLAGS = ['_authorized', '_protection_override', '_full', '_async'] as const

/** Result content is truncated in umbilical payloads — taps are observers, not sinks. */
const MAX_EVENT_RESULT_BYTES = 16_384

/**
 * The context of the tool call running now: the interrupt signal of its turn
 * (or of its task) and, for a task run, the task id. A call made from inside
 * another call inherits it through async context: adf_shell's
 * `adf compute_exec` directly, sandbox adf.* calls because CodeSandboxService
 * binds each execution's handler to its caller's context. So an interrupt or
 * cancel reaches the shell and the nested calls those start too.
 */
const callContext = new AsyncLocalStorage<ToolCallContext>()

/** The interrupt signal of the tool call running now, if any. */
export function currentToolSignal(): AbortSignal | undefined {
  return callContext.getStore()?.signal
}

/** Run `fn` so that the tool calls it makes stop at `signal` too. */
export function withToolSignal<T>(signal: AbortSignal, fn: () => T): T {
  const call = callContext.getStore()
  return callContext.run({ ...call, signal: call?.signal ? AbortSignal.any([call.signal, signal]) : signal }, fn)
}

/** Run `fn` as a call that another app makes beside the agent's turns (runtime/harness.ts). Its tool calls stop at `signal`. */
export function withCallingApp<T>(app: string, signal: AbortSignal, fn: () => T): T {
  return callContext.run({ app, signal }, fn)
}

/** The other app whose call is running now, if any. */
export function currentCallingApp(): string | undefined {
  return callContext.getStore()?.app
}

/** `protection` as the owner's question shows it: names the app that asks, when it is not the agent. */
export function withAskingApp(protection: ProtectionDenial): ProtectionDenial {
  const app = currentCallingApp()
  return app ? { ...protection, description: `Asked by ${app}: ${protection.description ?? protection.target}` } : protection
}

/**
 * Wait for `run`, or for `signal` to abort: null then. A tool that ignores
 * the signal goes on without holding its caller.
 */
export async function untilAborted<T>(signal: AbortSignal, run: Promise<T>): Promise<T | null> {
  let onAbort: (() => void) | undefined
  const aborted = new Promise<null>((resolve) => {
    // A call that stops the agent itself (sys_set_state off) has its result.
    onAbort = () => { if (currentToolSignal() !== signal) resolve(null) }
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([run, aborted])
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
    // A call left running after the race must not surface as unhandled.
    run.catch(() => {})
  }
}

/**
 * Run `fn` outside any tool call. A turn is never part of the call that set
 * it off (a msg_send to a local agent, an fs_write that fires a trigger), so
 * the turn's own calls must not inherit that call's signal, task or app. The
 * same holds for the functions the owner bound to an event: message filters,
 * triggers, taps and WebSocket handlers. A filter that stopped with the call
 * it checks would let the message through.
 */
export function outsideToolCall<T>(fn: () => T): T {
  return callContext.exit(fn)
}

/** A tool call that has started and not yet returned. */
interface ToolCallInFlight {
  name: string
  filePath?: string
  /** Aborted by Kill (stopToolCalls) only. */
  controller: AbortController
  /** Resolves when the tool has returned. */
  done: Promise<void>
}

/**
 * Every tool call in this process that has started and not returned, whoever
 * made it: a turn, a task, sandbox code, a trigger lambda, the shell. A call
 * leaves when its tool returns, so a tool that ignores its signal stays here
 * until it is actually done.
 */
const callsInFlight = new Set<ToolCallInFlight>()

/**
 * How long Kill waits, gate closed, for the tool calls it aborted to return.
 * A call still running after it makes the stop incomplete.
 */
export const KILL_TOOL_CALL_GRACE_MS = 5_000

/**
 * Kill's last step: abort every tool call in flight, whoever made it, and wait
 * up to `graceMs` for them to return. Returns the ones still running then
 * (see stoppedToolCallsRunning).
 */
export async function stopToolCalls(graceMs = KILL_TOOL_CALL_GRACE_MS): Promise<string[]> {
  const stopping = [...callsInFlight]
  for (const call of stopping) call.controller.abort()
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    Promise.all(stopping.map((call) => call.done)),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, graceMs) }),
  ])
  clearTimeout(timer)
  return stoppedToolCallsRunning()
}

/** The tool calls a Kill stopped that have still not returned, each as `tool (agent.adf)`. */
export function stoppedToolCallsRunning(): string[] {
  return [...callsInFlight].filter((call) => call.controller.signal.aborted).map(describeCall)
}

/** Kill's error while tool calls it stopped are still running. */
export function stopIncompleteError(stillRunning: readonly string[]): string {
  return `Stop incomplete: tool calls still running: ${stillRunning.join(', ')}.`
}

/** `tool (agent.adf)`, or the tool alone for a call with no agent file. */
function describeCall(call: ToolCallInFlight): string {
  const file = call.filePath?.split(/[\\/]/).pop()
  return file ? `${call.name} (${file})` : call.name
}

/** Optional call metadata. `toolUseId` is the LLM `tool_use.id`; code-driven calls omit it. */
export interface ToolExecutionContext {
  toolUseId?: string
  /**
   * Explicit umbilical provenance for calls that run OUTSIDE any `withSource`
   * scope (e.g. backgrounded async tools resumed from an IPC/HTTP approval
   * callback). When set, tool.* events are stamped with this agent id instead
   * of relying on the async-local context — which would otherwise be null.
   */
  agentId?: string
  /** See ToolCallContext.isolated. */
  isolated?: boolean
  /**
   * Skip the `tool.started` emission. Used when the caller already emitted
   * `tool.started` at enqueue time (async-restricted approval path) so a tap
   * still sees exactly one started + one terminal event per tool_use id.
   */
  suppressStarted?: boolean
  /**
   * Aborted when the owner interrupts the turn, cancels the task, or the agent
   * stops. Unset: the enclosing call's signal and task id, if any. Either way
   * the tool's own signal is also aborted by Kill (stopToolCalls).
   */
  signal?: AbortSignal
  /** The `adf_tasks` row this call runs as (an `_async` call). Set together with `signal`. */
  taskId?: string
  /** What a person approved (Tool.approvalSubject). The call is refused if it would run elsewhere now. */
  approved?: ApprovalSubject
}

/** Drop runtime-injected flags so tool.* payloads only carry what the caller asked for. */
export function stripInternalToolFlags(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input
  const rest = { ...(input as Record<string, unknown>) }
  for (const flag of INTERNAL_INPUT_FLAGS) delete rest[flag]
  return rest
}

function changedSinceApproval(name: string, approved: ApprovalSubject, now: ApprovalSubject | undefined): string {
  const change = now && now.description !== approved.description
    ? `Approved: ${approved.description} Now: ${now.description}`
    : `Approved: ${approved.description} The endpoint has another connection or container now.`
  return `${name} did not run: where it runs changed after your principal was asked. ${change} Call it again if this is still what you want.`
}

export class ToolRegistry {
  /** Daemon autostart only. Shared by all loops until discovery or its deadline. */
  initialDiscovery?: Promise<void>

  private tools: Map<string, Tool> = new Map()

  register(tool: Tool): void {
    this.tools.set(tool.name, tool)
  }

  unregister(name: string): boolean {
    return this.tools.delete(name)
  }

  /** Host-built tools that exist while their declaration does (provideDeclared). */
  private declaredFactories: Map<string, () => Tool> = new Map()

  /**
   * Register `name` for as long as the agent config declares it (enabled or
   * not), now and again on every config change via syncDeclared. For host
   * tools whose registration follows declaration presence — sys_code,
   * sys_lambda, npm_install, npm_uninstall. Without the re-sync, a tool the
   * owner declared on a running agent stayed unregistered ("not available")
   * until a restart. Access is still gated by the declaration on every call
   * path; this only decides whether an instance exists to be gated.
   */
  provideDeclared(name: string, make: () => Tool, declarations: ToolDeclaration[]): void {
    this.declaredFactories.set(name, make)
    this.syncDeclared(declarations)
  }

  /** Re-apply provideDeclared against a new config's declarations. */
  syncDeclared(declarations: ToolDeclaration[]): void {
    const declared = new Set(declarations.map((d) => d.name))
    for (const [name, make] of this.declaredFactories) {
      if (declared.has(name)) {
        if (!this.tools.has(name)) this.register(make())
      } else {
        this.unregister(name)
      }
    }
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name)
  }

  getAll(): Tool[] {
    return Array.from(this.tools.values())
  }

  /** Keep declaration order. The executor caches the complete provider snapshot. */
  getToolsForAgent(declarations: ToolDeclaration[]): Tool[] {
    const result: Tool[] = []
    for (const declaration of declarations) {
      if (!declaration.enabled || !declaration.visible) continue
      const tool = this.tools.get(declaration.name)
      if (tool) result.push(tool)
    }
    return result
  }

  /**
   * Execute a tool by name, with input validation.
   *
   * This is the single choke point for tool invocation — the LLM loop, sandbox
   * `adf.*` calls, and the shell pipeline all land here — so it is also the
   * single place `tool.*` umbilical events are emitted. Every invocation emits
   * exactly one `tool.started` and exactly one `tool.completed`/`tool.failed`,
   * including unknown tools, zod validation failures, and thrown errors.
   */
  async executeTool(
    name: string,
    input: unknown,
    workspace: AdfWorkspace,
    context?: ToolExecutionContext
  ): Promise<ToolResult> {
    // Breadcrumb for the dev stall monitor: if the main thread freezes inside a
    // tool, this is what the stall report names. No-op when the monitor is off.
    markActivity('tool', name)
    const agentId = context?.agentId
    const loop = ToolRegistry.safeLoopName(workspace)
    const filePath = ToolRegistry.safeFilePath(workspace)
    const base: Record<string, unknown> = {
      ...(filePath ? { filePath } : {}),
      name,
      ...(context?.toolUseId ? { id: context.toolUseId } : {}),
      input: stripInternalToolFlags(input),
    }
    if (!context?.suppressStarted) {
      ToolRegistry.emitToolEvent('tool.started', base, agentId, loop)
    }

    let result: ToolResult
    const enclosing: ToolCallContext | undefined = context?.signal
      ? { signal: context.signal, ...(context.taskId ? { taskId: context.taskId } : {}) }
      : callContext.getStore()
    // Every call gets a signal: its caller's (turn, task, enclosing call)
    // joined with its own, which Kill aborts whoever made the call.
    let returned!: () => void
    const inFlight: ToolCallInFlight = {
      name,
      filePath,
      controller: new AbortController(),
      done: new Promise<void>((resolve) => { returned = resolve }),
    }
    const signal = enclosing?.signal ? AbortSignal.any([enclosing.signal, inFlight.controller.signal]) : inFlight.controller.signal
    const app = currentCallingApp()
    const inherited: ToolCallContext = { signal, ...(enclosing?.taskId ? { taskId: enclosing.taskId } : {}), ...(app ? { app } : {}) }
    // `isolated` reaches this tool only; nested calls see the inherited context.
    const call = context?.isolated ? { ...inherited, isolated: true } : inherited
    callsInFlight.add(inFlight)
    try {
      result = await callContext.run(inherited, () => this.executeToolInner(name, input, workspace, call, context?.approved))
    } catch (error) {
      // Thrown here means the failure escaped the per-tool catch (e.g. an abort
      // propagating mid-batch). Record it, then re-throw — callers depend on it.
      ToolRegistry.emitToolEvent('tool.failed', {
        ...base,
        result: { content: `Tool "${name}" execution failed: ${String(error)}`, isError: true },
        isError: true,
      }, agentId, loop)
      throw error
    } finally {
      callsInFlight.delete(inFlight)
      returned()
    }

    const isError = result.isError === true
    ToolRegistry.emitToolEvent(isError ? 'tool.failed' : 'tool.completed', {
      ...base,
      result: { content: ToolRegistry.eventContent(result), isError },
      isError,
    }, agentId, loop)
    return result
  }

  /** Workspace file path, if the workspace exposes one. Never throws. */
  private static safeFilePath(workspace: AdfWorkspace): string | undefined {
    try {
      return typeof workspace?.getFilePath === 'function' ? workspace.getFilePath() : undefined
    } catch {
      return undefined
    }
  }

  /** The workspace's cognition loop (a forLoop() view), if any. Never throws. */
  private static safeLoopName(workspace: AdfWorkspace): string | undefined {
    try {
      return typeof workspace?.getLoopName === 'function' ? workspace.getLoopName() : undefined
    } catch {
      return undefined
    }
  }

  /**
   * The result content a tool.* event carries, cut to MAX_EVENT_RESULT_BYTES.
   * A jsonResult() is serialized with each long string cut first: that yields
   * the same first MAX_EVENT_RESULT_BYTES characters as its full JSON without
   * serializing a large file's content.
   */
  private static eventContent(result: ToolResult): string {
    const value = jsonResultValue(result)
    const content = value === undefined
      ? result.content
      : JSON.stringify(value, (_key, v: unknown) =>
        typeof v === 'string' && v.length > MAX_EVENT_RESULT_BYTES ? v.slice(0, MAX_EVENT_RESULT_BYTES) : v)
    if (typeof content !== 'string') return content
    if (Buffer.byteLength(content, 'utf-8') <= MAX_EVENT_RESULT_BYTES) return content
    return `${content.slice(0, MAX_EVENT_RESULT_BYTES)}\n[truncated]`
  }

  /** Emission is observability — it must never break a tool call. */
  private static emitToolEvent(eventType: string, payload: Record<string, unknown>, agentId?: string, loop?: string): void {
    try {
      emitUmbilicalEvent({ event_type: eventType, payload, ...(agentId ? { agentId } : {}), ...(loop ? { loop } : {}) })
    } catch { /* best-effort */ }
  }

  private async executeToolInner(
    name: string,
    input: unknown,
    workspace: AdfWorkspace,
    call: ToolCallContext,
    approved?: ApprovalSubject,
  ): Promise<ToolResult> {
    const tool = this.tools.get(name)
    if (!tool) {
      return { content: `Unknown tool: ${name}`, isError: true }
    }

    // Extract cross-cutting params before schema validation. These are not in individual tool
    // schemas and flow through code execution paths only (stripped from LLM calls by agent executor).
    //   _full       — return full/unabridged output (e.g. db_query)
    //   _authorized — caller is authorized code; tools may skip protection checks
    //                 (e.g. file protections and protected local tables)
    //   _protection_override — a human approved this exact call; bypasses ONLY
    //                 data-protection checks (file/meta/config locks). `true`, or
    //                 the request the approval is for (ProtectionDenial.request)
    const inputObj = input as Record<string, unknown> | undefined
    const hasFull = inputObj?._full === true
    const hasAuthorized = inputObj?._authorized === true
    const override = inputObj?._protection_override
    const hasProtectionOverride = override === true || (typeof override === 'string' && override !== '')
    let cleanInput: unknown = input
    if (inputObj && ('_full' in inputObj || '_authorized' in inputObj || '_protection_override' in inputObj)) {
      const { _full: _f, _authorized: _a, _protection_override: _p, ...rest } = inputObj
      cleanInput = rest
    }

    // Strip optional params that match their schema defaults.
    // Some models (e.g. GPT-5-class) fill in every optional param with defaults
    // instead of omitting them, which can cause validation conflicts.
    const sanitized = ToolRegistry.stripSchemaDefaults(cleanInput, tool.inputSchema)

    const parseResult = tool.inputSchema.safeParse(sanitized)
    if (!parseResult.success) {
      return {
        content: `Invalid input for tool "${name}": ${parseResult.error.message}`,
        isError: true
      }
    }

    // Re-attach cross-cutting params for tools that consume them.
    let toolInput: unknown = parseResult.data
    if (hasFull || hasAuthorized || hasProtectionOverride) {
      toolInput = {
        ...(parseResult.data as Record<string, unknown>),
        ...(hasFull ? { _full: true } : {}),
        ...(hasAuthorized ? { _authorized: true } : {}),
        ...(hasProtectionOverride ? { _protection_override: override } : {})
      }
    }

    try {
      if (approved) {
        // In the same tick as execute, which resolves the place itself first.
        const now = tool.approvalSubject?.(workspace)(parseResult.data)
        if (now?.binding !== approved.binding) return { content: changedSinceApproval(name, approved, now), isError: true }
      }
      return await tool.execute(toolInput, workspace, call)
    } catch (error) {
      return {
        content: `Tool "${name}" execution failed: ${String(error)}`,
        isError: true
      }
    }
  }

  /**
   * Strip optional properties whose values match their schema defaults.
   * Handles models that fill every optional param instead of omitting them.
   */
  private static stripSchemaDefaults(input: unknown, schema: ZodTypeAny): unknown {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return input

    const obj = input as Record<string, unknown>
    // Unwrap .refine()/.transform() wrappers (ZodEffects) — they hide the
    // object's .shape and would silently disable stripping.
    let objectSchema: ZodTypeAny = schema
    for (let i = 0; i < 5; i++) {
      const def = (objectSchema as { _def?: { typeName?: string; schema?: ZodTypeAny } })._def
      if (def?.typeName === 'ZodEffects' && def.schema) objectSchema = def.schema
      else break
    }
    const shape = (objectSchema as { shape?: Record<string, ZodTypeAny> }).shape
    if (!shape) return input

    const result: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(obj)) {
      const fieldSchema = shape[key]
      if (!fieldSchema) {
        result[key] = value
        continue
      }

      // Walk through ZodOptional/ZodDefault wrappers to find defaults
      let walker: ZodTypeAny = fieldSchema
      let schemaDefault: unknown = undefined
      let hasDefault = false
      let isOptional = false

      for (let i = 0; i < 5; i++) {
        const def = (walker as { _def?: Record<string, unknown> })._def
        if (!def) break
        if (def.typeName === 'ZodDefault') {
          hasDefault = true
          schemaDefault = typeof def.defaultValue === 'function'
            ? (def.defaultValue as () => unknown)()
            : def.defaultValue
        }
        if (def.typeName === 'ZodOptional') isOptional = true
        if (def.innerType) walker = def.innerType as ZodTypeAny
        else break
      }

      // Strip if optional and value matches the schema default
      if (isOptional && hasDefault && value === schemaDefault) continue
      // Strip injected cross-cutting params (not part of tool schemas)
      if (key === '_async' && value === false) continue
      if (key === '_reason') continue

      result[key] = value
    }
    return result
  }
}
