/**
 * Custom Middleware Executor
 *
 * Runs user-defined middleware lambdas through the CodeSandboxService.
 * Used by routes, inbox, outbox, and fetch pipelines.
 */

import type { MiddlewareRef } from '../../shared/types/adf-v02.types'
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

export interface MiddlewareInput {
  point: 'route' | 'inbox' | 'outbox' | 'fetch'
  data: unknown
  meta: Record<string, unknown>
}

export interface MiddlewareOutput {
  data?: unknown
  meta?: Record<string, unknown>
  reject?: { code: number; reason: string }
}

export interface MiddlewareChainResult {
  data: unknown
  meta: Record<string, unknown>
  rejected?: { code: number; reason: string }
}

/** A middleware entry point must be a bare JS identifier. */
const SAFE_FN_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/
/** Workspace-relative lambda path: no quotes, backslashes, newlines or traversal. */
const SAFE_FILE_PATH = /^[A-Za-z0-9_@./-]+$/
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

function rejectionFor(errorCode: string | undefined, handler: AdfCallHandler): { code: number; reason: string } {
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
  const lastColon = lambda.lastIndexOf(':')
  const filePath = lambda.slice(0, Math.max(lastColon, 0))
  const fnName = lambda.slice(lastColon + 1)
  // Anything outside a strict allowlist is refused rather than escaped: a
  // lambda ref is config, never a place for JS.
  if (!SAFE_FN_NAME.test(fnName) || !SAFE_FILE_PATH.test(filePath) || filePath.includes('..')) {
    throw new NoAnswerError(`Invalid lambda reference: "${lambda}" must be "<path>:<functionName>" with a plain path and identifier`)
  }

  const maySkip = (authorized: boolean): boolean =>
    !authorized && (workspace.getAgentConfig().security?.require_middleware_authorization ?? true)
  const source = await loadLambdaSource(workspace, filePath).catch((err: unknown) => {
    // It does not compile. That matters only when it would run.
    if (maySkip(workspace.isFileAuthorized(filePath))) return undefined
    throw err
  })
  if (source === null) throw new NoAnswerError(`File not found: ${filePath}`)
  if (source === undefined || maySkip(source.authorized)) return null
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

  const config = workspace.getAgentConfig()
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
 * Each middleware receives the current data + accumulated meta.
 * If any middleware returns `reject`, the chain short-circuits.
 *
 * A middleware that gives no answer rejects, whatever the cause: the data must
 * not pass without the check. Only one whose file is not authorized is skipped.
 */
export async function executeMiddlewareChain(
  refs: MiddlewareRef[],
  input: MiddlewareInput,
  workspace: AdfWorkspace,
  codeSandboxService: CodeSandboxService,
  adfCallHandler: AdfCallHandler,
  agentId: string
): Promise<MiddlewareChainResult> {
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
    try {
      ran = await runMiddleware(lambda, { point, data, meta }, workspace, codeSandboxService, adfCallHandler, agentId)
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
    if (output.reject) {
      log('warn', 'reject', `Rejected: ${output.reject.code} ${output.reject.reason}`, { stdout: stdout || undefined })
      return { data, meta, rejected: output.reject }
    }
    log('info', 'execute', `${point} middleware OK${output.data != null ? ' (transformed)' : ''}`, stdout ? { stdout } : undefined)
    if (output.data != null) data = output.data
    if (output.meta) meta = { ...meta, ...output.meta }
  }

  return { data, meta }
}
