/**
 * Custom Middleware Executor
 *
 * Runs user-defined middleware lambdas through the CodeSandboxService.
 * Used by routes, inbox, outbox, and fetch pipelines.
 */

import type { MiddlewareRef } from '../../shared/types/adf-v02.types'
import { parseMiddlewareRef } from '../../shared/utils/middleware-ref'
import type { AdfWorkspace } from '../adf/adf-workspace'
import type { CodeSandboxService } from '../runtime/code-sandbox'
import type { AdfCallHandler } from '../runtime/adf-call-handler'
import { loadLambdaSource } from '../runtime/ts-transpiler'
import { configIdOwner, sandboxIdFor } from '../runtime/sandbox-id'
import { withSource } from '../runtime/execution-context'
import { withAuthorization } from '../runtime/authorization-context'
import { emitUmbilicalEvent } from '../runtime/emit-umbilical'
import { RuntimeGate } from '../runtime/runtime-gate'
import { outsideToolCall } from '../tools/tool-registry'
import type { MiddlewareDataSchema } from './middleware-data'

export interface MiddlewareInput {
  point: 'route' | 'inbox' | 'outbox' | 'fetch'
  data: unknown
  meta: Record<string, unknown>
}

/** What a middleware should return. It is agent code: `data` and `reject` are checked before they are used. */
interface MiddlewareOutput {
  data?: unknown
  meta?: Record<string, unknown>
  reject?: unknown
}

export interface MiddlewareRejection { code: number; reason: string }

export interface MiddlewareChainResult<T> {
  data: T
  meta: Record<string, unknown>
  rejected?: MiddlewareRejection
}

/** The answers for a middleware that gave none. A route sends them to the remote caller, so the details stay in the log. */
const FAILED = { code: 500, reason: 'Middleware failed' }
const STOPPED = { code: 503, reason: 'Middleware stopped before it finished; try again' }
const TOO_LATE = { code: 503, reason: 'Middleware did not finish within its time limit; try again' }

/** Middleware that gave no answer. `errorCode` and `stdout` are those of its run. */
class NoAnswerError extends Error {
  constructor(message: string, readonly errorCode?: string, readonly stdout?: string) {
    super(message)
  }
}

function rejectionFor(errorCode: string | undefined, handler: AdfCallHandler): MiddlewareRejection {
  // Stopping an agent, or the daemon, ends what middleware waits for (MCP servers, shells), so any error can come from that.
  if (handler.agentStopping || RuntimeGate.tearingDown || errorCode === 'SANDBOX_TERMINATED') return STOPPED
  // SANDBOX_BUSY: the time limit passed while it waited for a free sandbox.
  if (errorCode === 'TIMEOUT' || errorCode === 'SANDBOX_BUSY') return TOO_LATE
  return FAILED
}

/** The answer a middleware returned. Nothing and null leave the data unchanged. */
function parseOutput(result: unknown, stdout?: string): MiddlewareOutput {
  let output: unknown
  try {
    output = (typeof result === 'string' ? JSON.parse(result) : result) ?? {}
  } catch { /* text, or an object that JSON cannot carry */ }
  if (typeof output !== 'object' || output === null || Array.isArray(output)) {
    throw new NoAnswerError('It must return an object that JSON can represent, or nothing', undefined, stdout)
  }
  return output
}

/**
 * A rejection always rejects. The sender could read a code that is not an HTTP
 * error as success, so such a code, or none, counts as 403.
 */
function parseRejection(reject: unknown): MiddlewareRejection {
  const { code, reason } = (typeof reject === 'string' ? { reason: reject } : Object(reject)) as { code?: unknown; reason?: unknown }
  const status = Number(code)
  return {
    code: Number.isInteger(status) && status >= 400 && status <= 599 ? status : 403,
    reason: typeof reason === 'string' && reason ? reason : 'Rejected by middleware',
  }
}

/** For the log. The data can come from a remote sender, so the text must not grow with it. */
const MAX_PROBLEMS = 5
const MAX_PROBLEMS_LENGTH = 500

/** The data a middleware returned. Without the parts its point needs, there is no changed data to continue with. */
function parseData<T>(schema: MiddlewareDataSchema<T>, data: unknown, stdout?: string): T {
  const parsed = schema.safeParse(data)
  if (parsed.success) return parsed.data
  const problems = parsed.error.issues.slice(0, MAX_PROBLEMS).map((i) => `${['data', ...i.path].join('.')}: ${i.message}`).join('; ')
  throw new NoAnswerError(`It returned invalid data (${problems.slice(0, MAX_PROBLEMS_LENGTH)})`, undefined, stdout)
}

/**
 * Run one middleware. Returns null when its file is not authorized and has to
 * be: it is skipped. Throws when it gives no answer.
 */
async function runMiddleware(
  lambda: string,
  input: MiddlewareInput,
  workspace: AdfWorkspace,
  codeSandboxService: CodeSandboxService,
  adfCallHandler: AdfCallHandler,
  agentId: string
): Promise<{ output: MiddlewareOutput; stdout?: string } | null> {
  // Anything outside a strict allowlist is refused rather than escaped: a
  // lambda ref is config, never a place for JS.
  const ref = parseMiddlewareRef(lambda)
  if (!ref) {
    throw new NoAnswerError(`Invalid lambda reference: "${lambda}" must be "<path>:<functionName>" with a plain path and identifier`)
  }

  const { filePath, fnName } = ref

  const config = workspace.getAgentConfig()
  const mustBeAuthorized = config.security?.require_middleware_authorization ?? true
  // Checked before the load, which compiles: a skipped file does not have to.
  // The load reads the same content and flag, with no await in between.
  if (mustBeAuthorized && workspace.readFile(filePath) !== null && !workspace.isFileAuthorized(filePath)) return null
  const source = await loadLambdaSource(workspace, filePath)
  if (source === null) throw new NoAnswerError(`File not found: ${filePath}`)
  const { code, authorized } = source

  // Set authorization context for any adf.* calls within this middleware.
  // The legacy field is kept in sync; per-call ALS scope below is what
  // actually drives handleCall's authorization check.
  adfCallHandler.setAuthorizationContext(authorized)
  const onAdfCall = (method: string, args: unknown) =>
    withAuthorization(authorized, () => adfCallHandler.handleCall(method, args))
  const toolConfig = {
    enabledTools: adfCallHandler.getEnabledToolNames(),
    hilTools: adfCallHandler.getHilToolNames(),
    isAuthorized: authorized
  }

  const eventSource = `lambda:${filePath}:${fnName}`
  const t0 = performance.now()
  emitUmbilicalEvent({
    event_type: 'lambda.started',
    agentId: config.id,
    source: eventSource,
    payload: { lambda_path: filePath, function_name: fnName, kind: 'middleware' }
  })
  const result = await outsideToolCall(() => withSource(eventSource, config.id, () =>
    codeSandboxService.execute(
      sandboxIdFor(agentId, 'mw', input.point),
      code,
      config.limits?.execution_timeout_ms,
      onAdfCall,
      toolConfig,
      {
        handlerAuthorized: authorized,
        agent: configIdOwner(config.id),
        call: { fn: fnName, arg: input, missing: `Middleware function ${fnName} not found in ${filePath}` },
      }
    )
  ))
  emitUmbilicalEvent({
    event_type: result.error ? 'lambda.failed' : 'lambda.completed',
    agentId: config.id,
    source: eventSource,
    payload: {
      lambda_path: filePath, function_name: fnName, kind: 'middleware',
      duration_ms: +(performance.now() - t0).toFixed(2),
      ...(result.error ? { error: result.error } : {})
    }
  })
  if (result.error) throw new NoAnswerError(result.error, result.errorCode, result.stdout)
  return { output: parseOutput(result.result, result.stdout), stdout: result.stdout }
}

/**
 * Execute a chain of middleware lambdas in order.
 * Each middleware receives the current data + accumulated meta. Data that one
 * returns replaces the current data, and must fit `schema`.
 * If any middleware returns `reject`, the chain short-circuits.
 *
 * A middleware that gives no answer rejects, whatever the cause: the data must
 * not pass without the check. Only one whose file is not authorized is skipped.
 */
export async function executeMiddlewareChain<T>(
  refs: MiddlewareRef[],
  input: MiddlewareInput & { data: T },
  schema: MiddlewareDataSchema<T>,
  workspace: AdfWorkspace,
  codeSandboxService: CodeSandboxService,
  adfCallHandler: AdfCallHandler,
  agentId: string
): Promise<MiddlewareChainResult<T>> {
  const { point } = input
  let data = input.data
  let meta = { ...input.meta }

  for (const { lambda } of refs) {
    // The outcome holds without its log entry: Stop and Kill can close the file first.
    const log = (level: string, event: string, message: string, details?: unknown): void => {
      try { workspace.insertLog(level, 'middleware', event, lambda, message, details) } catch (err) {
        console.warn(`[Middleware] Log entry not written (${message}):`, err)
      }
    }

    let ran: Awaited<ReturnType<typeof runMiddleware>>
    let rejected: MiddlewareRejection | undefined
    let changed: T | undefined
    try {
      ran = await runMiddleware(lambda, { point, data, meta }, workspace, codeSandboxService, adfCallHandler, agentId)
      if (ran?.output.reject) rejected = parseRejection(ran.output.reject)
      else if (ran?.output.data != null) changed = parseData(schema, ran.output.data, ran.stdout)
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      const { errorCode, stdout } = err instanceof NoAnswerError ? err : {} as Partial<NoAnswerError>
      log('error', 'execute', `Rejected: ${lambda} gave no answer. ${error}`, { error, stdout: stdout || undefined })
      return { data, meta, rejected: rejectionFor(errorCode, adfCallHandler) }
    }
    if (!ran) {
      log('warn', 'skipped', `Middleware ${lambda} skipped — not authorized`)
      continue
    }

    const { output, stdout } = ran
    if (rejected) {
      log('warn', 'reject', `Rejected: ${rejected.code} ${rejected.reason}`, { stdout: stdout || undefined })
      return { data, meta, rejected }
    }
    log('info', 'execute', `${point} middleware OK${changed !== undefined ? ' (transformed)' : ''}`, stdout ? { stdout } : undefined)
    if (changed !== undefined) data = changed
    if (output.meta) meta = { ...meta, ...output.meta }
  }

  return { data, meta }
}
