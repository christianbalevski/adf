import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { Tool, ToolCallContext } from '../tool.interface'
import type { AdfWorkspace } from '../../adf/adf-workspace'
import type { ToolResult, ToolProviderFormat } from '../../../shared/types/tool.types'
import type { CodeSandboxService } from '../../runtime/code-sandbox'
import { configIdOwner, sandboxIdFor } from '../../runtime/sandbox-id'
import type { AdfCallHandler } from '../../runtime/adf-call-handler'
import { loadLambdaSource } from '../../runtime/ts-transpiler'
import { withSource } from '../../runtime/execution-context'
import { withAuthorization } from '../../runtime/authorization-context'
import { emitUmbilicalEvent } from '../../runtime/emit-umbilical'

function buildInputSchema(maxTimeout: number) {
  return z.object({
    source: z
      .string()
      .min(1)
      .describe(
        'File path, optionally with :function_name (e.g. "utils/parser.ts:parse"). Calls main() if no function specified.'
      ),
    args: z
      .record(z.unknown())
      .optional()
      .describe('Arguments object passed as the single parameter to the function. Functions must accept one object parameter, e.g. function add({ a, b }) { return a + b; }'),
    timeout: z
      .number()
      .int()
      .min(1000)
      .max(maxTimeout)
      .optional()
      .describe(`Execution timeout in milliseconds. Default and max: ${maxTimeout} (your limits.execution_timeout_ms).`)
  })
}

/**
 * Tool that calls agent-authored functions stored in adf_files.
 * The function code runs in the same sandbox Worker with a fresh vm.Context,
 * with full access to the `adf` proxy for tool calls and model_invoke.
 */
export class SysLambdaTool implements Tool {
  readonly name = 'sys_lambda'
  readonly description =
    'Call a function from a script file in the workspace. The function receives the provided args as a single object parameter — use destructuring: function add({ a, b }) { return a + b; }. Functions have access to the `adf` object for calling tools and model_invoke. If no function name is specified (e.g. just "utils.js"), calls main(). Use "file.js:functionName" to call a specific function.'
  private schema: { maxTimeout: number; inputSchema: ReturnType<typeof buildInputSchema> } | null = null
  readonly category = 'external' as const

  private codeSandboxService: CodeSandboxService
  private adfCallHandler: AdfCallHandler
  private agentId: string
  private readMaxTimeout: () => number | undefined

  /** `sandboxKind`: names the per-file sandboxes; the pre-LLM hook has its own. */
  constructor(
    codeSandboxService: CodeSandboxService,
    adfCallHandler: AdfCallHandler,
    agentId: string,
    maxTimeout?: () => number | undefined,
    private readonly sandboxKind: 'fn' | 'hook_fn' = 'fn'
  ) {
    this.codeSandboxService = codeSandboxService
    this.adfCallHandler = adfCallHandler
    this.agentId = agentId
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
    const { source, args, timeout } = input as z.infer<ReturnType<typeof buildInputSchema>>

    // Parse source: "path/file.ts:functionName" or just "path/file.ts"
    let filePath: string
    let functionName: string

    const colonIdx = source.lastIndexOf(':')
    if (colonIdx > 0 && colonIdx < source.length - 1) {
      const afterColon = source.substring(colonIdx + 1)
      if (/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(afterColon)) {
        filePath = source.substring(0, colonIdx)
        functionName = afterColon
      } else {
        filePath = source
        functionName = 'main'
      }
    } else {
      filePath = source
      functionName = 'main'
    }

    // Read the source file (transpile .ts automatically)
    const lambda = await loadLambdaSource(workspace, filePath)
    if (lambda === null) {
      return {
        content: `File "${filePath}" not found in workspace files`,
        isError: true
      }
    }

    // Authorization context: based on file authorization status.
    //
    // Every agent-side path to an authorized target is gated before this
    // method (authorized-code-binding.ts): the loop's call needs the owner's
    // approval, unauthorized code is refused (REQUIRES_AUTHORIZED_CALLER) and
    // the shell asks the owner. So fileAuthorized alone is the privilege the
    // lambda runs with.
    const { code, authorized: fileAuthorized } = lambda
    this.adfCallHandler.setAuthorizationContext(fileAuthorized)

    // Log execution start
    workspace.insertLog('info', 'sys_lambda', 'execute', source, `${functionName}()`, args ? { args } : undefined)

    // Execute via CodeSandboxService with the adf RPC bridge.
    // Bind the file's authorization to every call this lambda makes, so when
    // it returns to its caller the caller's auth context is unchanged.
    const onAdfCall = (method: string, callArgs: unknown) =>
      withAuthorization(fileAuthorized, () => this.adfCallHandler.handleCall(method, callArgs))

    const toolConfig = {
      enabledTools: this.adfCallHandler.getEnabledToolNames(),
      hilTools: this.adfCallHandler.getHilToolNames(),
      isAuthorized: this.adfCallHandler.getAuthorizationContext()
    }

    const t0 = performance.now()
    emitUmbilicalEvent({
      event_type: 'lambda.started',
      agentId: this.agentId,
      source: `lambda:${filePath}:${functionName}`,
      payload: { lambda_path: filePath, function_name: functionName, kind: 'sys_lambda' }
    })
    // onAdfCall is bound to the file's authorization; toolConfig's copy
    // comes from the ambient context and can disagree.
    const options = {
      handlerAuthorized: fileAuthorized,
      // The pre-LLM hook knows the agent by its config id, the others by its file path.
      agent: this.sandboxKind === 'hook_fn' ? configIdOwner(this.agentId) : this.agentId,
      call: {
        fn: functionName,
        arg: args ?? {},
        missing: `Function "${functionName}" not found in "${filePath}". Available functions should be declared at the top level.`,
      },
    }
    // Run as a task, the lambda gets a sandbox of its own so cancelling the
    // task can terminate it without killing the warm per-file worker.
    const taskId = context?.taskId
    const result = await withSource(`lambda:${filePath}:${functionName}`, this.agentId, () => taskId
      ? this.codeSandboxService.executeIsolated(sandboxIdFor(this.agentId, 'task', taskId), code, timeout ?? this.maxTimeout, onAdfCall, toolConfig, { ...options, signal: context.signal })
      : this.codeSandboxService.execute(sandboxIdFor(this.agentId, this.sandboxKind, filePath), code, timeout ?? this.maxTimeout, onAdfCall, toolConfig, options)
    )
    const durationMs = +(performance.now() - t0).toFixed(2)
    emitUmbilicalEvent({
      event_type: result.error ? 'lambda.failed' : 'lambda.completed',
      agentId: this.agentId,
      source: `lambda:${filePath}:${functionName}`,
      payload: {
        lambda_path: filePath, function_name: functionName, kind: 'sys_lambda',
        duration_ms: durationMs,
        ...(result.error ? { error: result.error } : {})
      }
    })

    const parts: string[] = []

    if (result.error) {
      parts.push(`Error: ${result.error}`)
    } else if (result.result !== undefined) {
      parts.push(result.result)
    }

    if (result.stdout && result.stdout.length > 0) {
      if (parts.length > 0) parts.push('')
      parts.push('Output:')
      parts.push(result.stdout)
    }

    if (parts.length === 0) {
      parts.push('Function executed successfully (no return value).')
    }

    // Log execution result
    workspace.insertLog(
      result.error ? 'error' : 'info',
      'sys_lambda', 'result', source,
      `${functionName}() → ${result.error ? 'error' : 'ok'} (${durationMs}ms)`,
      result.stdout ? { stdout: result.stdout } : undefined
    )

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
