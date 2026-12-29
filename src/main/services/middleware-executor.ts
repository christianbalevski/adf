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
import { loadLambdaSource, type LambdaSource } from '../runtime/ts-transpiler'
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
/** The answers for a middleware that never gave one. A route sends them to the remote caller. */
const STOPPED = { code: 503, reason: 'Middleware stopped before it finished; try again' }
const TOO_LATE = { code: 503, reason: 'Middleware did not finish within its time limit; try again' }

/** The rejection for a middleware that ended without an answer; undefined for one that failed on its own. */
function rejectionFor(errorCode: string | undefined, handler: AdfCallHandler): MiddlewareChainResult['rejected'] {
  // Stopping an agent, or the daemon, ends what middleware waits for (MCP servers, shells), so any error can come from that.
  if (handler.agentStopping || RuntimeGate.tearingDown || errorCode === 'SANDBOX_TERMINATED') return STOPPED
  // SANDBOX_BUSY: the time limit passed while it waited for a free sandbox.
  if (errorCode === 'TIMEOUT' || errorCode === 'SANDBOX_BUSY') return TOO_LATE
  return undefined
}

/**
 * Execute a chain of middleware lambdas in order.
 * Each middleware receives the current data + accumulated meta.
 * If any middleware returns `reject`, the chain short-circuits.
 *
 * A middleware that fails is skipped, so a broken one does not block all
 * traffic. One that was ended before it answered (Stop, Kill, a crash, the time
 * limit) rejects: the data must not pass without the check.
 */
export async function executeMiddlewareChain(
  refs: MiddlewareRef[],
  input: MiddlewareInput,
  workspace: AdfWorkspace,
  codeSandboxService: CodeSandboxService,
  adfCallHandler: AdfCallHandler,
  agentId: string
): Promise<MiddlewareChainResult> {
  let currentData = input.data
  let currentMeta = { ...input.meta }

  const sandboxId = sandboxIdFor(agentId, 'mw', input.point)

  for (const ref of refs) {
    const lastColon = ref.lambda.lastIndexOf(':')
    if (lastColon <= 0) {
      workspace.insertLog('warn', 'middleware', 'execute', ref.lambda, `Invalid lambda format: ${ref.lambda}`)
      continue
    }
    const filePath = ref.lambda.slice(0, lastColon)
    const fnName = ref.lambda.slice(lastColon + 1)

    // Anything outside a strict allowlist is refused rather than escaped: a
    // lambda ref is config, never a place for JS.
    if (!SAFE_FN_NAME.test(fnName) || !SAFE_FILE_PATH.test(filePath) || filePath.includes('..')) {
      workspace.insertLog('warn', 'middleware', 'execute', ref.lambda,
        `Invalid lambda reference: "${ref.lambda}" must be "<path>:<functionName>" with a plain path and identifier`)
      continue
    }

    let source: LambdaSource | null
    try {
      source = await loadLambdaSource(workspace, filePath)
    } catch (err) {
      workspace.insertLog('error', 'middleware', 'execute', ref.lambda, `${err instanceof Error ? err.message : String(err)}`)
      continue
    }
    if (source === null) {
      workspace.insertLog('warn', 'middleware', 'execute', ref.lambda, `File not found: ${filePath}`)
      continue
    }

    // Middleware authorization check
    const config = workspace.getAgentConfig()
    const requireAuth = config.security?.require_middleware_authorization ?? true
    const { code, authorized: fileAuthorized } = source

    if (requireAuth && !fileAuthorized) {
      workspace.insertLog('warn', 'middleware', 'skipped', ref.lambda,
        `Middleware ${filePath} skipped — not authorized`)
      continue
    }

    // Set authorization context for any adf.* calls within this middleware.
    // The legacy field is kept in sync; per-call ALS scope below is what
    // actually drives handleCall's authorization check.
    adfCallHandler.setAuthorizationContext(fileAuthorized)
    const onAdfCall = (method: string, args: unknown) =>
      withAuthorization(fileAuthorized, () => adfCallHandler.handleCall(method, args))
    const toolConfig = {
      enabledTools: adfCallHandler.getEnabledToolNames(),
      hilTools: adfCallHandler.getHilToolNames(),
      isAuthorized: fileAuthorized
    }

    // The outcome holds without its log entry: Stop and Kill can close the file first.
    const log = (level: string, event: string, message: string, data?: unknown): void => {
      try { workspace.insertLog(level, 'middleware', event, ref.lambda, message, data) } catch (err) {
        console.warn(`[Middleware] Log entry not written (${message}):`, err)
      }
    }

    const middlewareInput: MiddlewareInput = {
      point: input.point,
      data: currentData,
      meta: currentMeta
    }

    try {
      const config = workspace.getAgentConfig()
      const timeout = config.limits?.execution_timeout_ms

      const t0 = performance.now()
      emitUmbilicalEvent({
        event_type: 'lambda.started',
        agentId: config.id,
        source: `lambda:${filePath}:${fnName}`,
        payload: { lambda_path: filePath, function_name: fnName, kind: 'middleware' }
      })
      const result = await outsideToolCall(() => withSource(`lambda:${filePath}:${fnName}`, config.id, () =>
        codeSandboxService.execute(
          sandboxId,
          code,
          timeout,
          onAdfCall,
          toolConfig,
          {
            handlerAuthorized: fileAuthorized,
            agent: configIdOwner(config.id),
            call: { fn: fnName, arg: middlewareInput, missing: `Middleware function ${fnName} not found in ${filePath}` },
          }
        )
      ))
      emitUmbilicalEvent({
        event_type: result.error ? 'lambda.failed' : 'lambda.completed',
        agentId: config.id,
        source: `lambda:${filePath}:${fnName}`,
        payload: {
          lambda_path: filePath, function_name: fnName, kind: 'middleware',
          duration_ms: +(performance.now() - t0).toFixed(2),
          ...(result.error ? { error: result.error } : {})
        }
      })

      if (result.error) {
        const rejected = rejectionFor(result.errorCode, adfCallHandler)
        log('error', 'execute',
          rejected ? `Rejected: ${ref.lambda} gave no answer. ${result.error}` : `Error in ${ref.lambda}`,
          { error: result.error, stdout: result.stdout || undefined })
        if (rejected) return { data: currentData, meta: currentMeta, rejected }
        continue
      }

      let output: MiddlewareOutput = {}
      try {
        // null, like nothing, leaves the data unchanged.
        output = (typeof result.result === 'string' ? JSON.parse(result.result) : result.result) ?? {}
      } catch {
        // Non-JSON result — treat as pass-through
      }

      if (output.reject) {
        log('warn', 'reject',
          `Rejected: ${output.reject.code} ${output.reject.reason}`, { stdout: result.stdout || undefined })
        return {
          data: currentData,
          meta: currentMeta,
          rejected: output.reject
        }
      }

      // Log successful execution (include stdout if any)
      log('info', 'execute',
        `${input.point} middleware OK${output.data != null ? ' (transformed)' : ''}`,
        result.stdout ? { stdout: result.stdout } : undefined)

      if (output.data != null) {
        currentData = output.data
      }

      if (output.meta) {
        currentMeta = { ...currentMeta, ...output.meta }
      }
    } catch (err) {
      log('error', 'execute', `Exception in ${ref.lambda}: ${err}`)
      const rejected = rejectionFor(undefined, adfCallHandler)
      if (rejected) return { data: currentData, meta: currentMeta, rejected }
    }
  }

  return { data: currentData, meta: currentMeta }
}
