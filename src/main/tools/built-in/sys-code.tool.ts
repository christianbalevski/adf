import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { Tool, ToolCallContext } from '../tool.interface'
import type { AdfWorkspace } from '../../adf/adf-workspace'
import type { ToolResult, ToolProviderFormat } from '../../../shared/types/tool.types'
import type { CodeSandboxService } from '../../runtime/code-sandbox'
import type { AdfCallHandler } from '../../runtime/adf-call-handler'
import { withAuthorization } from '../../runtime/authorization-context'
import { emitUmbilicalEvent } from '../../runtime/emit-umbilical'

function buildInputSchema(maxTimeout: number) {
  return z.object({
    code: z
      .string()
      .min(1)
      .describe(
        'JavaScript code to execute. Supports async/await. Use the `adf` object to call tools (e.g. `await adf.fs_read({ path: "file.md" })`), invoke the LLM (`await adf.model_invoke({ prompt: "..." })`), or call functions (`await adf.sys_lambda({ source: "utils.js", args: { x: 1 } })`). Import statements for allowed Node.js modules (crypto, buffer, url, path, util, etc.) and standard library packages (xlsx, pdf-lib, cheerio, yaml, date-fns, jimp, docx, jszip, sql.js, mupdf) are supported. Additional packages can be installed via npm_install.'
      ),
    timeout: z
      .number()
      .int()
      .min(1000)
      .max(maxTimeout)
      .optional()
      .describe(`Execution timeout in milliseconds. Default and max: ${maxTimeout} (your limits.execution_timeout_ms).`),
    clear_state: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        'Whether to clear the sandbox state before executing. Defaults to true (fresh environment each call). Set to false to preserve variables and functions from previous calls. Use false for multi-step investigative work that reuses loaded data or helpers across calls.'
      )
  })
}

/**
 * Tool that executes JavaScript code in a sandboxed vm.Context.
 * Each agent (and each side loop) gets its own sandbox. With clear_state: false
 * the code's top-level declarations and imports stay defined for the next call
 * (see code-transform.ts). Code has access to the `adf` proxy object for calling
 * tools, model_invoke, and sys_lambda. Allowed Node.js modules can be imported.
 */
export class SysCodeTool implements Tool {
  readonly name = 'sys_code'
  readonly description =
    'Execute JavaScript code in a sandboxed environment with access to agent tools via the `adf` object. ' +
    'Supports async/await. Call any enabled tool: `await adf.fs_read({ path: "file.md" })`. ' +
    'Invoke the LLM: `await adf.model_invoke({ prompt: "..." })`. ' +
    'Call workspace functions: `await adf.sys_lambda({ source: "utils.js:parse", args: {...} })`. ' +
    'Import allowed Node.js modules: `import { randomUUID } from "crypto"`. ' +
    'Allowed modules: crypto, buffer, url, querystring, path, util, string_decoder, punycode, assert, events, stream, zlib. ' +
    'Standard library packages (always available): xlsx, pdf-lib, mupdf, docx, jszip, sql.js, cheerio, yaml, date-fns, jimp. ' +
    'Additional packages can be installed via npm_install (pure JS only, no native addons). ' +
    'Set clear_state to false to preserve variables between calls. For multi-step investigations, load data once into a variable and pass clear_state: false on every follow-up call instead of re-fetching; any call with the default (true) wipes saved state. ' +
    'Saved state lives in memory and is also lost when the sandbox restarts (idle for a few minutes, a timeout, an app restart); the result says when that happened. Keep data that must last in a file or a local table.'
  private schema: { maxTimeout: number; inputSchema: ReturnType<typeof buildInputSchema> } | null = null
  readonly category = 'external' as const

  private service: CodeSandboxService
  private agentId: string
  private sandboxId: string
  private adfCallHandler: AdfCallHandler | null
  private readMaxTimeout: () => number | undefined

  /** `sandboxId` defaults to `agentId`; a side loop passes its own so its
   *  saved state is separate from main's. */
  constructor(service: CodeSandboxService, agentId: string, adfCallHandler?: AdfCallHandler, maxTimeout?: () => number | undefined, sandboxId?: string) {
    this.service = service
    this.agentId = agentId
    this.sandboxId = sandboxId ?? agentId
    this.adfCallHandler = adfCallHandler ?? null
    this.readMaxTimeout = maxTimeout ?? (() => undefined)
  }

  /** The agent's limits.execution_timeout_ms, read live so a raised limit applies without a restart. */
  private get maxTimeout(): number {
    return this.readMaxTimeout() ?? 30_000
  }

  get inputSchema(): ReturnType<typeof buildInputSchema> {
    const maxTimeout = this.maxTimeout
    if (this.schema?.maxTimeout !== maxTimeout) this.schema = { maxTimeout, inputSchema: buildInputSchema(maxTimeout) }
    return this.schema.inputSchema
  }

  async execute(input: unknown, workspace: AdfWorkspace, context?: ToolCallContext): Promise<ToolResult> {
    const { code, timeout, clear_state } = input as z.infer<ReturnType<typeof buildInputSchema>>
    // Run as a task, the code gets a sandbox of its own so cancelling the task
    // can terminate it without wiping the agent's persistent sandbox. It
    // therefore neither sees nor clears that sandbox's state.
    const taskId = context?.taskId
    if (taskId && clear_state === false) {
      return {
        content: 'sys_code with clear_state: false cannot run as a task (_async): a task runs in a sandbox of its own and cannot see or keep saved state. Drop _async to use saved state.',
        isError: true,
      }
    }

    // The shell's `node` (context.isolated) also runs in a sandbox of its own,
    // like a real node process: it neither sees nor clears saved state.
    const isolatedId = taskId ? `${this.sandboxId}:task:${taskId}` : context?.isolated ? `${this.sandboxId}:shell` : null

    if (clear_state && !isolatedId) {
      this.service.destroy(this.sandboxId)
    }
    // Saved state was asked for but there is no sandbox to hold it: a first
    // call, or one that restarted since. Checked right before execute(), which
    // reaches its worker without yielding, so nothing can reap it in between.
    const newSandbox = clear_state === false && !isolatedId && !this.service.has(this.sandboxId)

    // Inline code is never authorized. setAuthorizationContext keeps the
    // legacy field in sync for any caller still reading it; withAuthorization
    // around handleCall is what actually scopes the per-call check.
    this.adfCallHandler?.setAuthorizationContext(false)

    const onAdfCall = this.adfCallHandler
      ? (method: string, args: unknown) =>
          withAuthorization(false, () => this.adfCallHandler!.handleCall(method, args))
      : undefined

    const toolConfig = this.adfCallHandler
      ? {
          enabledTools: this.adfCallHandler.getEnabledToolNames(),
          hilTools: this.adfCallHandler.getHilToolNames(),
          isAuthorized: this.adfCallHandler.getAuthorizationContext()
        }
      : undefined

    // Inline sandboxed code is a lambda invocation with no backing file — it
    // gets the same lambda.* lifecycle under kind 'sys_code'.
    emitUmbilicalEvent({
      event_type: 'lambda.started',
      agentId: workspace.ownAgentId(),
      payload: { kind: 'sys_code' }
    })
    const t0 = performance.now()
    let result: Awaited<ReturnType<CodeSandboxService['execute']>>
    try {
      // handlerAuthorized is hard false — inline code is never authorized and
      // onAdfCall is bound that way. toolConfig.isAuthorized reads the ambient
      // context, which is `true` whenever sys_code runs inside an authorized
      // lambda; feeding that to the sandbox's auth-level tracking marked the
      // agent's main sandbox as mixed-level forever.
      const options = { handlerAuthorized: false, agent: this.agentId }
      result = isolatedId
        ? await this.service.executeIsolated(isolatedId, code, timeout ?? this.maxTimeout, onAdfCall, toolConfig, { ...options, signal: context?.signal })
        : await this.service.execute(this.sandboxId, code, timeout ?? this.maxTimeout, onAdfCall, toolConfig, { ...options, persist: true })
    } catch (err) {
      emitUmbilicalEvent({
        event_type: 'lambda.failed',
        agentId: workspace.ownAgentId(),
        payload: {
          kind: 'sys_code',
          duration_ms: +(performance.now() - t0).toFixed(2),
          error: err instanceof Error ? err.message : String(err),
        }
      })
      throw err
    }
    const durationMs = +(performance.now() - t0).toFixed(2)
    emitUmbilicalEvent({
      event_type: result.error ? 'lambda.failed' : 'lambda.completed',
      agentId: workspace.ownAgentId(),
      payload: {
        kind: 'sys_code',
        duration_ms: durationMs,
        ...(result.error ? { error: result.error } : {})
      }
    })

    const parts: string[] = []

    if (result.error) {
      parts.push(`Error: ${result.error}`)
      try { workspace.insertLog('error', 'sys_code', 'result', null, `Error (${durationMs}ms): ${result.error.slice(0, 200)}`) } catch { /* non-fatal */ }
    } else if (result.result !== undefined) {
      parts.push(`Result: ${result.result}`)
    }

    if (result.stdout && result.stdout.length > 0) {
      if (parts.length > 0) parts.push('')
      parts.push('Output:')
      parts.push(result.stdout)
    }

    // If nothing at all — no result, no error, no stdout
    if (parts.length === 0) {
      parts.push('Code executed successfully (no output).')
    }

    if (newSandbox) {
      parts.unshift('Note: this call ran in a new sandbox, so nothing from earlier calls is defined. Keep data that must outlast the sandbox in a file (fs_write) or a local table.', '')
    }

    return {
      content: parts.join('\n'),
      isError: !!result.error
    }
  }

  toProviderFormat(): ToolProviderFormat {
    return {
      name: this.name,
      description: this.description,
      input_schema: zodToJsonSchema(this.inputSchema) as Record<string, unknown>
    }
  }
}
