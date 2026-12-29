import { AsyncLocalStorage } from 'node:async_hooks'
import { nanoid } from 'nanoid'
import { runTask, type TaskCompletedFn } from './task-run'
import { currentCallingApp, currentToolSignal, withAskingApp, type ToolRegistry } from '../tools/tool-registry'
import type { AdfWorkspace } from '../adf/adf-workspace'
import { AgentNetworks } from '../services/agent-network'
import { isReservedMcpRuntimePurpose, mcpRuntimeIdentityAccess, isCodeForbiddenIdentityWrite } from '../adf/adf-workspace'
import type { AgentConfig, ModelConfig, CodeExecutionConfig, MetaProtectionLevel, FileProtectionLevel, AlfAttestation, TaskEntry } from '../../shared/types/adf-v02.types'
import { CODE_EXECUTION_DEFAULTS, META_PROTECTION_LEVELS, FILE_PROTECTION_LEVELS } from '../../shared/types/adf-v02.types'
import { readAdfAttestations, addPeerAttestation, issuePeerAttestation } from '../services/attestation.service'
import type { LLMProvider } from '../providers/provider.interface'
import type { LLMMessage, ContentBlock } from '../../shared/types/provider.types'
import { getTokenUsageService } from '../services/token-usage.service'
import type { AdfCallResult } from './code-sandbox'
import { asksOwner, withProtectionOverride, type ProtectionDenial } from '../../shared/types/tool.types'
import { noteHostProgramRefusal, ownerWrote } from './owner-refusals'
import type { LlmCallEventData } from '../../shared/types/adf-event.types'
import { callLlmWithMetadata, getAttachedLlmCallMetadata, toLlmCallEventData } from './llm-call-metadata'
import { emitUmbilicalEvent } from './emit-umbilical'
import { withAuthorization, currentAuthorization } from './authorization-context'
import { contextInjectedEvent, type AgentSession, type QueuedContextInjection } from './agent-session'
import type { AgentExecutionEvent } from '../../shared/types/ipc.types'
import { currentSourceOrUnknown } from './execution-context'
import { LOOP_RESET_TOOLS, TURN_ONLY_TOOLS, loopResetRefusal } from '../tools/built-in/loop-reset-tools'
import { dedupeToolDeclarations, restrictedMethods, toolIsRestricted } from '../../shared/utils/tool-declarations'
import { authorizedCodeIn } from './authorized-code-binding'

/** Raw message from sandbox input — supports system role unlike LLMMessage. */
interface ModelInvokeMessage {
  role: 'system' | 'user' | 'assistant'
  content: string | ModelInvokeContentBlock[]
}

interface ModelInvokeContentBlock {
  type: 'text' | 'image_url' | 'input_audio' | 'video_url'
  text?: string
  image_url?: { url: string }
  input_audio?: { data: string; format: string }
  video_url?: { url: string }
}

interface ModelInvokeInput {
  messages: ModelInvokeMessage[]
  /** Shorthand: a single user message. Used only when `messages` is absent/empty. */
  prompt?: string
  /** Shorthand: a system message prepended when `prompt` is used. */
  system?: string
  model?: string
  temperature?: number
  max_tokens?: number
  top_p?: number
  provider_params?: Record<string, unknown>
}

export interface AdfCallHandlerOptions {
  toolRegistry: ToolRegistry
  workspace: AdfWorkspace
  config: AgentConfig
  provider: LLMProvider
  /** The host's provider for a config (model_invoke's `model` param, a loop's `model` override): called with this handler's live config and the model. */
  createProvider?: (config: AgentConfig) => LLMProvider
  /** Resolve an identity value from adf_identity (respects code_access flag). Never falls back to app-level settings. */
  resolveIdentity?: (purpose: string) => string | null
  /** This agent's Ed25519 signing key (PKCS8 DER) for attestation_issue. Handles envelope/password decryption. */
  getSigningKey?: () => Buffer | null
  networks: AgentNetworks
}

/** Code-execution-only methods (not regular tools — gated by code_execution config). */
export const CODE_EXECUTION_METHODS: ReadonlySet<keyof CodeExecutionConfig> = new Set<keyof CodeExecutionConfig>([
  'model_invoke', 'sys_lambda', 'task_resolve', 'loop_inject', 'identity_status', 'get_identity', 'set_identity', 'emit_event',
  'attestation_list', 'attestation_add', 'attestation_issue'
])

/** Methods that only authorized code may call, whatever `restricted_methods` lists. */
const AUTHORIZED_CODE_METHODS: readonly string[] = ['authorize_file', 'set_meta_protection', 'set_file_protection']

/**
 * Remove the internal flags that the code behind `args` may not set: from
 * unauthorized code, every flag that grants a privilege (the registry passes
 * them on to the tool); from any code, which approved request a run answers.
 */
function dropPrivilegeFlags(args: unknown, authorized: boolean): void {
  if (!args || typeof args !== 'object') return
  const record = args as Record<string, unknown>
  if (!authorized) delete record._authorized
  if (!authorized || typeof record._protection_override === 'string') delete record._protection_override
}

/**
 * Routes `adf_call` requests from sandbox code to the appropriate handler:
 * tool execution, model_invoke, sys_lambda, task_resolve, or loop_inject.
 */
export class AdfCallHandler {
  private toolRegistry: ToolRegistry
  private workspace: AdfWorkspace
  private config: AgentConfig
  /** The provider of the executor this handler serves (model_invoke's default). */
  private providerSource: () => LLMProvider
  private createProvider?: (config: AgentConfig) => LLMProvider
  private resolveIdentity?: (purpose: string) => string | null
  private getSigningKey?: () => Buffer | null
  // Bound by assembleAgent after it creates/restores the active session.
  // Keeping this optional preserves code-only and serving runtimes that do not
  // own an agent conversation.
  private session: AgentSession | null = null

  /**
   * Fallback authorization flag for callers that haven't migrated to
   * withAuthorization() yet. Per-call ALS context (currentAuthorization())
   * takes precedence — see `effectiveAuthorization()`.
   */
  private isAuthorized = false

  private effectiveAuthorization(): boolean {
    const fromContext = currentAuthorization()
    return fromContext !== undefined ? fromContext : this.isAuthorized
  }

  /**
   * The sys_lambda calls around the one running now, for circular detection.
   * Kept per async call chain, so calls that only overlap do not see each
   * other. A call from the sandbox runs in the context of the execution that
   * made it (CodeSandboxService.execute). `running`: code that a finished
   * lambda left behind (a timer) keeps its context, but is not inside it.
   */
  private readonly callStack = new AsyncLocalStorage<ReadonlyArray<{ key: string; running: boolean }>>()

  /** Task lifecycle callbacks (set by assembleAgent for main, by the loop pool for side loops) */
  onTaskCreated?: (task: TaskEntry) => void
  onTaskCompleted?: TaskCompletedFn

  /**
   * Fires when a synchronous lambda tool call returns endTurn (e.g. sys_set_state).
   * Sync calls don't go through the task lifecycle, so this is the only signal the
   * executor gets to apply state transitions like 'off'.
   */
  onLambdaToolEndTurn?: (tool: string, resultContent: string) => void

  /** HIL task approval callback — signals executor to proceed with tool execution */
  /** Returns true when an executor held the request (AgentExecutor.resolveHilTask). */
  onHilApproved?: (taskId: string, approved: boolean, modifiedArgs?: Record<string, unknown>, feedback?: string, byOwner?: boolean) => boolean | void

  /** Blocking HIL override request for protection denials hit by unauthorized code.
   *  Absent (e.g. serving runtimes without an executor) → denial returned as a plain error. */
  requestProtectionApproval?: (
    method: string,
    args: unknown,
    protection: ProtectionDenial
  ) => Promise<{ approved: boolean; modifiedArgs?: Record<string, unknown>; feedback?: string }>

  onLlmCall?: (data: LlmCallEventData) => void

  /** A `loop_inject` row was written: its live event for the host's clients.
   *  Not sent on the umbilical, because it carries the content. */
  onContextInjected?: (event: AgentExecutionEvent) => void

  /** Set by assembleAgent when the agent's teardown begins: from then on, calls can fail because of it. */
  agentStopping = false

  private readonly networks: AgentNetworks

  constructor(options: AdfCallHandlerOptions) {
    this.networks = options.networks
    this.toolRegistry = options.toolRegistry
    this.workspace = options.workspace
    this.config = options.config
    this.providerSource = () => options.provider
    this.createProvider = options.createProvider
    this.resolveIdentity = options.resolveIdentity
    this.getSigningKey = options.getSigningKey
  }

  updateConfig(config: AgentConfig): void {
    this.config = config
  }

  /** Read the provider live from the executor this handler serves, so a
   *  model change on that executor reaches model_invoke too. */
  followProvider(source: () => LLMProvider): void {
    this.providerSource = source
  }

  /**
   * A sibling handler bound to a side loop's scoped workspace and DERIVED
   * config (docs/design/agent-loops-mvp.md §6.1).
   *
   * Handing a loop the host's handler would defeat every attenuation the
   * derived config carries: the `code_execution` profile, the tool allow-list,
   * and every `workspace.getLoopName()` guard downstream (a root-workspace
   * handler writes a side loop's rows into main's streams). Provider, identity
   * and signing ride along, because a loop is a facet of the agent rather than
   * a separate one: same file, same credentials, different mind.
   */
  forLoop(workspace: AdfWorkspace, config: AgentConfig, toolRegistry?: ToolRegistry): AdfCallHandler {
    return new AdfCallHandler({
      toolRegistry: toolRegistry ?? this.toolRegistry,
      workspace,
      config,
      provider: this.providerSource(),
      createProvider: this.createProvider,
      resolveIdentity: this.resolveIdentity,
      getSigningKey: this.getSigningKey,
      networks: this.networks,
    })
  }

  /**
   * A provider for a different model id, or null when the host wired no
   * factory. The loop pool uses this to honour a loop's `model` override
   * without every host having to thread a provider factory of its own.
   */
  providerForModel(model: ModelConfig): LLMProvider | null {
    // A factory failure (unknown provider id, missing credentials) propagates:
    // the caller decides whether to fall back, and must not do so silently
    // when the override names a different provider than the host's.
    // The live config, so an owner's edit of a provider entry reaches it.
    return this.createProvider?.({ ...this.config, model }) ?? null
  }

  /** Bind the live conversation session used for boundary-safe loop injection. */
  attachSession(session: AgentSession): void {
    this.session = session
  }

  /** The live session for private execution-bound handler facets. */
  getAttachedSession(): AgentSession | null {
    return this.session
  }

  /** Best-effort log to adf_logs — never throws. */
  private logCall(level: string, event: string, target: string | null, message: string): void {
    try { this.workspace.insertLog(level, 'adf_call', event, target, message) } catch { /* non-fatal */ }
  }

  /** Get the tool registry (used by SystemScopeHandler for shell command triggers) */
  getToolRegistry(): ToolRegistry {
    return this.toolRegistry
  }

  /** Set the authorization context for the current execution. Called before each sandbox execution. */
  setAuthorizationContext(authorized: boolean): void {
    this.isAuthorized = authorized
  }

  /**
   * Get the current authorization context. Prefers the per-call ALS value
   * established by withAuthorization(); falls back to the legacy field for
   * any caller that hasn't migrated yet.
   */
  getAuthorizationContext(): boolean {
    return this.effectiveAuthorization()
  }

  /**
   * Unauthorized code may not run or schedule authorized code (sys_lambda,
   * a timer's or a WebSocket's lambda): it would borrow the owner's
   * authority at a time it chose. Here it is refused; the loop's own call,
   * and the shell's, go to the owner for approval.
   */
  private refuseAuthorizedCode(method: string, args: unknown): AdfCallResult | null {
    const authorizedFile = authorizedCodeIn(method, args, this.workspace)
    if (!authorizedFile) return null
    this.logCall('warn', 'call_rejected', method, `Unauthorized code cannot run authorized code "${authorizedFile}"`)
    return {
      error: `Cannot call authorized code from unauthorized context: "${authorizedFile}" is authorized, so ${method} may name it only from authorized code. Make the call from the agent's turn, where the owner is asked to approve it, or from an authorized file.`,
      errorCode: 'REQUIRES_AUTHORIZED_CALLER'
    }
  }

  /**
   * Handle an adf_call from sandbox code.
   * Routes to model_invoke, sys_lambda, or tool execution.
   */
  async handleCall(method: string, args: unknown): Promise<AdfCallResult> {
    // The sandbox finishes code that is running when the agent stops. What another app started must not act after that.
    if (currentCallingApp() && currentToolSignal()?.aborted) return { error: `${this.config.name} was stopped.`, errorCode: 'ABORTED' }
    const authorized = this.effectiveAuthorization()
    dropPrivilegeFlags(args, authorized)
    const refused = authorized ? null : this.refuseAuthorizedCode(method, args)
    if (refused) return refused
    try {
      // Check before CE dispatch. An explicit per-agent restricted_methods
      // list replaces its default.
      if (!authorized && (AUTHORIZED_CODE_METHODS.includes(method) || restrictedMethods(this.config).includes(method))) {
        this.logCall('warn', 'call_rejected', method, `"${method}" requires authorized code`)
        return {
          error: `"${method}" can only be called from authorized code. Ask the owner to authorize the source file.`,
          errorCode: 'REQUIRES_AUTHORIZED_CODE'
        }
      }

      // Authorized-code-only: bypass meta/file protection (same privilege as UI)
      if (authorized) {
        switch (method) {
          case 'sys_set_meta': return this.handleAuthorizedSetMeta(args)
          case 'sys_delete_meta': return this.handleAuthorizedDeleteMeta(args)
          case 'authorize_file': return this.handleAuthorizeFile(args)
          case 'set_meta_protection': return this.handleSetMetaProtection(args)
          case 'set_file_protection': return this.handleSetFileProtection(args)
        }
      }

      // Code-execution-only methods — gated by code_execution config
      if (CODE_EXECUTION_METHODS.has(method as keyof CodeExecutionConfig)) {
        const ce = { ...CODE_EXECUTION_DEFAULTS, ...this.config.code_execution }
        if (!ce[method as keyof CodeExecutionConfig]) {
          this.logCall('warn', 'call_rejected', method, `Code execution method "${method}" is disabled`)
          return {
            error: `"${method}" is disabled in code_execution config`,
            errorCode: 'DISABLED'
          }
        }
        switch (method) {
          case 'model_invoke': return await this.handleModelInvoke(args)
          case 'sys_lambda': return await this.handleSysLambda(args)
          case 'task_resolve': return await this.handleTaskResolve(args)
          case 'loop_inject': return this.handleLoopInject(args)
          case 'identity_status': return this.handleIdentityStatus()
          case 'get_identity': return this.handleGetIdentity(args)
          case 'set_identity': return this.handleSetIdentity(args)
          case 'emit_event': return this.handleEmitEvent(args)
          case 'attestation_list': return this.handleAttestationList()
          case 'attestation_add': return this.handleAttestationAdd(args)
          case 'attestation_issue': return this.handleAttestationIssue(args)
        }
      }

      // Excluded tools (say, ask) — cannot be called from code
      if (TURN_ONLY_TOOLS.has(method)) {
        this.logCall('warn', 'call_rejected', method, `Excluded tool "${method}" called from code`)
        return {
          error: `Tool "${method}" cannot be called from code`,
          errorCode: 'EXCLUDED_TOOL'
        }
      }

      // sys_code from code would run in, or wipe, the agent's saved sys_code
      // state behind the agent's back. As a task (_async) it runs in a sandbox
      // of its own and cannot touch that state, so only that form is allowed.
      const asTask = !!args && typeof args === 'object' && ((args as { _async?: unknown })._async === true || (args as { _async?: unknown })._async === 'true')
      if (method === 'sys_code' && !asTask) {
        this.logCall('warn', 'call_rejected', method, 'sys_code called from code')
        return {
          error: 'sys_code cannot be called from code: code is already running. Run the code directly, call adf.sys_lambda, or pass _async: true to run it as a separate task.',
          errorCode: 'EXCLUDED_TOOL'
        }
      }

      // Loop-reset signals (loop_compact, loop_clear) are inert from code: the
      // executor keys off the model's top-level tool name, so this path would
      // return the tool's optimistic "initiated" text with nothing compacted.
      // Refuse plainly rather than lie. See tools/built-in/loop-reset-tools.ts.
      if (LOOP_RESET_TOOLS.has(method)) {
        this.logCall('warn', 'call_rejected', method, `Loop-reset tool "${method}" called from code`)
        return {
          error: loopResetRefusal(method, 'code'),
          errorCode: 'EXCLUDED_TOOL'
        }
      }

      // Check tool existence and configuration
      // The turn's reading of duplicates (first wins, restricted/locked sticky).
      const toolDecl = dedupeToolDeclarations(this.config.tools).deduped.find(t => t.name === method)

      if (!toolDecl) {
        // Check if tool exists in registry but isn't declared
        const tool = this.toolRegistry.get(method)
        if (!tool) {
          this.logCall('warn', 'call_rejected', method, `Tool "${method}" not found`)
          return {
            error: `Tool "${method}" not found`,
            errorCode: 'NOT_FOUND'
          }
        }
        this.logCall('warn', 'call_rejected', method, `Tool "${method}" is not declared in agent config`)
        return {
          error: `Tool "${method}" is not declared in agent config`,
          errorCode: 'DISABLED'
        }
      }

      // Restricted tool: only authorized code can call directly
      // Authorized code bypasses disabled and HIL checks
      const authorizedBypass = !!toolDecl.restricted && authorized

      if (toolIsRestricted(method, this.config) && !authorized) {
        this.logCall('warn', 'call_rejected', method, `Tool "${method}" requires authorized code`)
        return {
          error: `"${method}" can only be called from authorized code. Ask the owner to authorize the source file.`,
          errorCode: 'REQUIRES_AUTHORIZED_CODE'
        }
      }

      if (!toolDecl.enabled && !authorizedBypass) {
        this.logCall('warn', 'call_rejected', method, `Tool "${method}" is disabled`)
        return {
          error: `Tool "${method}" is disabled`,
          errorCode: 'DISABLED'
        }
      }

      // Check tool is actually registered. Mesh tools (msg_send, agent_discover,
      // ws_*) get registered into the per-agent toolRegistry by
      // MeshManager.registerAgent → registerCommunicationTools. If they're
      // missing, the agent was either (a) never registered with the mesh because
      // the mesh was disabled at registration time, or (b) registered but its
      // tool registry was rebuilt afterward without re-registration. The error
      // string distinguishes the two so the user knows where to look.
      if (!this.toolRegistry.get(method)) {
        const meshTools = ['msg_send', 'agent_discover', 'ws_connect', 'ws_disconnect', 'ws_connections', 'ws_send']
        if (meshTools.includes(method)) {
          this.logCall('warn', 'call_rejected', method, `Mesh tool "${method}" missing from registry — agent not registered with the mesh`)
          return {
            error: `Mesh tool "${method}" is not available in this agent's tool registry. The mesh network may be disabled, or this agent was not (re-)registered after enabling the mesh. Check that the mesh is on and restart this agent.`,
            errorCode: 'MESH_TOOL_UNAVAILABLE'
          }
        }
        this.logCall('warn', 'call_rejected', method, `Tool "${method}" not available`)
        return { error: `Tool "${method}" is not available`, errorCode: 'NOT_FOUND' }
      }

      // _async: true — execute tool in background, return task reference
      const argsObj = args as Record<string, unknown> | undefined
      if (argsObj && (argsObj._async === true || argsObj._async === 'true')) {
        const { _async: _, ...cleanArgs } = argsObj
        const taskId = `task_${nanoid(12)}`
        this.workspace.insertTask(taskId, method, JSON.stringify(cleanArgs), 'lambda')
        const created = this.workspace.getTask(taskId)
        if (created) this.onTaskCreated?.(created)
        // Capture authorization at schedule time — subsequent sandbox executions may flip it.
        const capturedAuthorized = authorized
        this.executeAsyncToolFromLambda(taskId, method, cleanArgs, capturedAuthorized).catch(err => {
          console.error(`[AdfCallHandler] Async tool ${method} (task ${taskId}) error:`, err)
        })
        return { result: JSON.stringify({ task_id: taskId, status: 'running', tool: method }) }
      }

      // Auto-convert Buffer/Uint8Array content for fs_write (binary passthrough from lambdas)
      if (method === 'fs_write') {
        const a = args as Record<string, unknown> | undefined
        if (a && (Buffer.isBuffer(a.content) || (a.content instanceof Uint8Array))) {
          a.content = Buffer.from(a.content as Uint8Array).toString('base64')
          if (!a.encoding) a.encoding = 'base64'
          if (!a.mime_type) a.mime_type = 'application/octet-stream'
        }
      }

      // Authorized code carries the same privileges as the UI — inject _authorized so
      // tools (fs_write, fs_delete, db_execute, ...) can bypass protection checks. The agent
      // executor strips this flag from LLM tool calls, so unauthorized code cannot forge it.
      const toolArgs = authorized && args && typeof args === 'object'
        ? { ...(args as Record<string, unknown>), _authorized: true }
        : args

      // Execute the tool
      let result = await this.toolRegistry.executeTool(method, toolArgs, this.workspace)

      // Protection denial from unauthorized code → blocking HIL override
      // approval (auto-denied on timeout by the executor). Approve re-executes
      // the exact (possibly human-modified) call with a one-time bypass.
      let asked = args
      while (result.isError && asksOwner(result.protection, authorized) && this.requestProtectionApproval) {
        const p = result.protection
        const decision = await this.requestProtectionApproval(method, asked, p)
        if (decision.approved) {
          asked = decision.modifiedArgs ?? asked
          result = await this.toolRegistry.executeTool(method, withProtectionOverride(asked, p), this.workspace)
          // Only a tool that names its requests may ask again (what was approved changed).
          if (result.protection?.request) continue
          break
        }
        const fb = decision.feedback?.trim()
        this.logCall('warn', 'call_rejected', method, `Protection override rejected for "${p.target}"`)
        return {
          error: `"${method}" was blocked (${p.kind}: "${p.target}" is ${p.level}) and the authorizer rejected the override.${fb ? ` Feedback: ${fb}` : ''}`,
          errorCode: 'PROTECTION_DENIED'
        }
      }

      if (result.isError) {
        this.logCall('warn', 'call_error', method, result.content.slice(0, 200))
        return {
          error: result.content,
          errorCode: 'TOOL_ERROR'
        }
      }

      // Propagate end-turn side effects for sync lambda calls (e.g. sys_set_state).
      // Sync calls bypass the task lifecycle, so this is the executor's only signal.
      if (result.endTurn) {
        try { this.onLambdaToolEndTurn?.(method, result.content) } catch { /* never break the call */ }
      }

      return { result: result.content }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      this.logCall('error', 'call_error', method, errorMsg.slice(0, 200))
      return {
        error: errorMsg,
        errorCode: 'INTERNAL_ERROR'
      }
    }
  }

  /**
   * Owner/runtime control-plane helper for resolving tasks outside sandbox code.
   * Runs with authorized privileges so the daemon can approve tasks that require
   * owner authorization without depending on a lambda file context.
   */
  async resolveTask(args: unknown): Promise<AdfCallResult> {
    return await withAuthorization(true, () => this.handleTaskResolve(args, true))
  }

  /**
   * Handle model_invoke — direct LLM call with messages array, no tools or streaming.
   */
  private async handleModelInvoke(args: unknown): Promise<AdfCallResult> {
    const input = args as ModelInvokeInput

    // Accept the common { prompt, system } shorthand agents tend to guess
    if ((!Array.isArray(input.messages) || input.messages.length === 0) &&
        typeof input.prompt === 'string' && input.prompt.length > 0) {
      input.messages = [
        ...(typeof input.system === 'string' && input.system.length > 0
          ? [{ role: 'system' as const, content: input.system }]
          : []),
        { role: 'user' as const, content: input.prompt }
      ]
    }

    // Validate messages
    if (!Array.isArray(input.messages) || input.messages.length === 0) {
      return {
        error: 'model_invoke requires a non-empty "messages" array, e.g. { messages: [{ role: "user", content: "..." }] } — or the shorthand { prompt: "...", system?: "..." }',
        errorCode: 'INVALID_INPUT'
      }
    }

    const validRoles = new Set(['system', 'user', 'assistant'])
    for (const msg of input.messages) {
      if (!msg.role || !validRoles.has(msg.role)) {
        return {
          error: `Invalid message role "${msg.role}" — must be "system", "user", or "assistant"`,
          errorCode: 'INVALID_INPUT'
        }
      }
      if (msg.content === undefined || msg.content === null) {
        return {
          error: 'Each message must have a "content" field',
          errorCode: 'INVALID_INPUT'
        }
      }
    }

    // Validate content block types — only text and multimodal types are supported
    const ALLOWED_BLOCK_TYPES = new Set(['text', 'image_url', 'input_audio', 'video_url'])
    for (const msg of input.messages) {
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          const t = (block as { type: string }).type
          if (!ALLOWED_BLOCK_TYPES.has(t)) {
            return {
              error: `Unsupported content block type "${t}" — allowed types: ${[...ALLOWED_BLOCK_TYPES].join(', ')}`,
              errorCode: 'INVALID_INPUT'
            }
          }
          const refusal = this.networks.mediaRefusal(this.config.id, block as ContentBlock)
          if (refusal) return { error: refusal, errorCode: 'INVALID_INPUT' }
        }
      }
    }

    const refusal = this.networks.paramsRefusal(this.config.id, this.config, { provider_params: input.provider_params })
    if (refusal) return { error: refusal, errorCode: 'INVALID_INPUT' }

    // Extract system messages (must be at the start, before any user/assistant messages)
    let systemText = ''
    let systemDone = false
    const conversationMessages: ModelInvokeMessage[] = []

    for (const msg of input.messages) {
      if (msg.role === 'system') {
        if (systemDone) {
          return {
            error: 'System messages must appear at the start of the messages array, before any user/assistant messages',
            errorCode: 'INVALID_INPUT'
          }
        }
        const text = this.extractTextContent(msg.content)
        if (systemText) systemText += '\n'
        systemText += text
      } else {
        systemDone = true
        conversationMessages.push(msg)
      }
    }

    if (conversationMessages.length === 0) {
      return {
        error: 'messages must contain at least one user or assistant message',
        errorCode: 'INVALID_INPUT'
      }
    }

    // Convert to LLMMessage[] — pass multimodal blocks through as content arrays
    const messages: LLMMessage[] = conversationMessages.map(msg => {
      if (typeof msg.content === 'string') {
        return { role: msg.role as 'user' | 'assistant', content: msg.content }
      }
      const hasMedia = msg.content.some(b => b.type === 'image_url' || b.type === 'input_audio' || b.type === 'video_url')
      if (!hasMedia) {
        return { role: msg.role as 'user' | 'assistant', content: this.extractTextContent(msg.content) }
      }
      // Build content blocks preserving multimodal blocks for the provider
      const blocks: ContentBlock[] = []
      for (const b of msg.content) {
        if (b.type === 'text' && b.text) {
          blocks.push({ type: 'text', text: b.text })
        } else if (b.type === 'image_url' && b.image_url) {
          blocks.push({ type: 'image_url', image_url: b.image_url })
        } else if (b.type === 'input_audio' && b.input_audio) {
          blocks.push({ type: 'input_audio', input_audio: b.input_audio })
        } else if (b.type === 'video_url' && b.video_url) {
          blocks.push({ type: 'video_url', video_url: b.video_url })
        }
      }
      return { role: msg.role as 'user' | 'assistant', content: blocks }
    })

    // Resolve provider — use override model if specified and different from config
    let provider = this.providerSource()
    if (input.model && input.model !== this.config.model.model_id) {
      if (!this.createProvider) {
        return {
          error: 'Model override is not available — no provider factory configured',
          errorCode: 'MODEL_ERROR'
        }
      }
      try {
        provider = this.providerForModel({ ...this.config.model, model_id: input.model })!
      } catch (err) {
        return {
          error: `Failed to create provider for model "${input.model}": ${err instanceof Error ? err.message : String(err)}`,
          errorCode: 'MODEL_ERROR'
        }
      }
    }

    // Resolve parameters — input overrides config; unset ones are not sent
    const temperature = input.temperature ?? this.config.model.temperature ?? undefined
    const maxTokens = (input.max_tokens ?? this.config.model.max_tokens) || undefined
    const topP = input.top_p ?? this.config.model.top_p ?? undefined

    try {
      const { response, metadata } = await callLlmWithMetadata(provider, {
        system: systemText,
        messages,
        maxTokens,
        temperature,
        topP,
        providerParams: input.provider_params ?? this.config.model.provider_params,
        // One-shot: a cache write would cost more than plain input and is not read.
        oneShot: true,
        // The call that ran this code (sys_code, sys_lambda) stops the request.
        signal: currentToolSignal(),
      })
      const eventData = toLlmCallEventData(metadata, 'model_invoke')
      this.onLlmCall?.(eventData)
      this.emitLlmCallEvent(eventData)

      // Extract text from response content blocks
      const textParts: string[] = []
      for (const block of response.content) {
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text)
        }
      }

      // Record token usage
      getTokenUsageService().recordUsage(
        metadata.provider,
        metadata.model,
        metadata.input_tokens,
        metadata.output_tokens,
        {
          cache_read: metadata.cache_read_tokens,
          cache_write: metadata.cache_write_tokens,
          reasoning: metadata.reasoning_tokens,
          cost_usd: metadata.cost_usd
        }
      )
      // Durable per-call usage record: model_invoke calls produce no loop row
      // (turn/compaction usage lives on loop rows), so log the usage to
      // adf_logs where agents can query it via SQL.
      try {
        this.workspace.insertLog('info', 'model_invoke', 'llm_call', metadata.model,
          `tokens in=${metadata.input_tokens} out=${metadata.output_tokens}`, {
            provider: metadata.provider,
            model: metadata.model,
            input_tokens: metadata.input_tokens,
            output_tokens: metadata.output_tokens,
            cache_read_tokens: metadata.cache_read_tokens,
            reasoning_tokens: metadata.reasoning_tokens
          })
      } catch { /* non-fatal */ }

      if (textParts.length === 0) {
        return {
          error: 'Model returned empty content',
          errorCode: 'MODEL_REFUSED'
        }
      }

      return { result: textParts.join(''), raw: true }
    } catch (err) {
      const metadata = getAttachedLlmCallMetadata(err)
      if (metadata) {
        const eventData = toLlmCallEventData(metadata, 'model_invoke')
        this.onLlmCall?.(eventData)
        this.emitLlmCallEvent(eventData)
      }
      const errorMsg = `model_invoke failed: ${err instanceof Error ? err.message : String(err)}`
      this.logCall('error', 'model_invoke', null, errorMsg.slice(0, 200))
      return {
        error: errorMsg,
        errorCode: 'MODEL_ERROR'
      }
    }
  }

  private emitLlmCallEvent(data: LlmCallEventData): void {
    const { source, ...rest } = data
    emitUmbilicalEvent({
      event_type: data.stop_reason === 'error' ? 'llm.failed' : 'llm.completed',
      agentId: this.config.id,
      payload: { ...rest, call_source: source },
    })
  }

  /** Extract text from string or content block array. */
  private extractTextContent(content: string | ModelInvokeContentBlock[]): string {
    if (typeof content === 'string') return content
    return content
      .filter(b => b.type === 'text' && b.text)
      .map(b => b.text!)
      .join('')
  }

  /**
   * Handle sys_lambda — delegate to the sys_lambda tool.
   * Circular calls are detected with callStack.
   */
  private async handleSysLambda(args: unknown): Promise<AdfCallResult> {
    const input = args as { source?: string; args?: Record<string, unknown> }

    if (!input.source || typeof input.source !== 'string') {
      return {
        error: 'sys_lambda requires a "source" string parameter',
        errorCode: 'INVALID_INPUT'
      }
    }

    // Parse source: "path/file.ts:functionName" or just "path/file.ts"
    const colonIdx = input.source.lastIndexOf(':')
    let filePath: string
    let functionName: string

    // Check if colon separates a function name (not part of the file path)
    if (colonIdx > 0 && !input.source.substring(0, colonIdx).includes('/')) {
      filePath = input.source.substring(0, colonIdx)
      functionName = input.source.substring(colonIdx + 1)
    } else if (colonIdx > 0 && colonIdx < input.source.length - 1) {
      // For paths like "utils/parser.ts:parse"
      const afterColon = input.source.substring(colonIdx + 1)
      if (/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(afterColon)) {
        filePath = input.source.substring(0, colonIdx)
        functionName = afterColon
      } else {
        filePath = input.source
        functionName = 'main'
      }
    } else {
      filePath = input.source
      functionName = 'main'
    }

    // Circular call detection
    const callKey = `${filePath}:${functionName}`
    const callers = (this.callStack.getStore() ?? []).filter((caller) => caller.running)
    if (callers.some((caller) => caller.key === callKey)) {
      const path = [...callers.map((caller) => caller.key), callKey].join(' → ')
      this.logCall('error', 'call_rejected', callKey, `Circular sys_lambda: ${path}`)
      return {
        error: `Circular sys_lambda detected: ${path}`,
        errorCode: 'CIRCULAR_CALL'
      }
    }

    const current = { key: callKey, running: true }
    try {
      // Read the source file
      const fileContent = this.workspace.readFile(filePath)
      if (fileContent === null) {
        return {
          error: `File "${filePath}" not found`,
          errorCode: 'NOT_FOUND'
        }
      }

      // Unauthorized callers never get here with an authorized target:
      // handleCall refuses them first (authorizedCodeIn).

      // The sys_lambda tool will handle execution — delegate to it
      const sysLambdaTool = this.toolRegistry.get('sys_lambda')
      if (!sysLambdaTool) {
        return {
          error: 'sys_lambda tool is not registered',
          errorCode: 'NOT_FOUND'
        }
      }

      const result = await this.callStack.run([...callers, current], () => sysLambdaTool.execute(
        { source: input.source, args: input.args },
        this.workspace
      ))

      if (result.isError) {
        return { error: result.content, errorCode: 'FN_ERROR' }
      }

      return { result: result.content }
    } finally {
      current.running = false
    }
  }

  /**
   * Handle task_resolve — approve, deny, or modify an intercepted task.
   * `byOwner`: the owner answers through the daemon, not code of the agent.
   */
  private async handleTaskResolve(args: unknown, byOwner = false): Promise<AdfCallResult> {
    const input = args as {
      task_id?: string
      action?: 'approve' | 'deny' | 'pending_approval'
      reason?: string
      modified_args?: Record<string, unknown>
      requires_authorization?: boolean
    }

    const privileged = byOwner || this.effectiveAuthorization()
    dropPrivilegeFlags(input.modified_args, privileged)

    if (!input.task_id || typeof input.task_id !== 'string') {
      return { error: 'task_resolve requires a "task_id" string parameter', errorCode: 'INVALID_INPUT' }
    }
    if (!input.action || !['approve', 'deny', 'pending_approval'].includes(input.action)) {
      return { error: 'task_resolve requires "action" to be "approve", "deny", or "pending_approval"', errorCode: 'INVALID_INPUT' }
    }

    const task = this.workspace.getTask(input.task_id)
    if (!task) {
      return { error: `Task "${input.task_id}" not found`, errorCode: 'NOT_FOUND' }
    }
    if (task.status !== 'pending' && task.status !== 'pending_approval') {
      return { error: `Task "${input.task_id}" is in status "${task.status}" — can only resolve pending or pending_approval tasks`, errorCode: 'INVALID_STATE' }
    }

    // Set requires_authorization on the task (one-way: can only be set to true, never unset)
    if (input.requires_authorization === true && !task.requires_authorization) {
      this.workspace.setTaskRequiresAuthorization(input.task_id, true)
      task.requires_authorization = true
    }

    // Check task-level authorization before allowing approve/deny
    if (task.requires_authorization && !this.effectiveAuthorization()) {
      // Unauthorized code gets here only when the agent's restricted_methods
      // omits task_resolve. It may then deny or set pending_approval, which
      // only narrow what runs. Approve stays authorized-only.
      if (input.action === 'approve') {
        this.logCall('warn', 'call_rejected', 'task_resolve', `Task "${input.task_id}" requires authorized code to resolve`)
        return {
          error: `Task "${input.task_id}" requires authorized code to resolve. Ask the owner to authorize the source file.`,
          errorCode: 'REQUIRES_AUTHORIZED_CODE'
        }
      }
    }

    const protection = task.approval_meta?.protection as ProtectionDenial | undefined
    if (input.action === 'approve' && protection?.kind === 'host_process' && !byOwner) {
      this.logCall('warn', 'call_rejected', 'task_resolve', `Task "${input.task_id}" starts a host process; only the owner can approve it`)
      return {
        error: `Task "${input.task_id}" starts a program on the owner's computer. Only the owner can approve it, not code.`,
        errorCode: 'OWNER_APPROVAL_REQUIRED'
      }
    }

    switch (input.action) {
      case 'approve': {
        const storedArgs = JSON.parse(task.args)
        dropPrivilegeFlags(storedArgs, privileged)
        const refused = privileged ? null : this.refuseAuthorizedCode(task.tool, input.modified_args ?? storedArgs)
        if (refused) return refused

        // Executor-managed tasks (HIL): signal the executor to proceed — it executes the tool itself
        if (task.executor_managed) {
          this.workspace.updateTaskStatus(input.task_id, 'running')
          this.onHilApproved?.(input.task_id, true, input.modified_args, undefined, byOwner)
          return { result: JSON.stringify({ task_id: input.task_id, status: 'approved' }) }
        }

        // Deferred tasks (async/on_tool_call): execute the tool here
        // A __protection marker in the stored args means this task was parked
        // by a protection denial — the approval carries a one-time bypass.
        const hadProtection = storedArgs != null && typeof storedArgs === 'object' && '__protection' in storedArgs
        let toolArgs = input.modified_args ?? storedArgs
        if (hadProtection && toolArgs != null && typeof toolArgs === 'object') {
          const { __protection: _pp, ...rest } = toolArgs as Record<string, unknown>
          toolArgs = withProtectionOverride(rest, storedArgs.__protection as ProtectionDenial | undefined)
        }
        await runTask(this.workspace, task.id, task.tool, (...a) => this.onTaskCompleted?.(...a), async (signal) => {
          const result = await this.toolRegistry.executeTool(task.tool, toolArgs, this.workspace, { signal, taskId: task.id })
          // What was approved changed, or the runtime restarted since: ask again.
          if (!hadProtection || !result.isError || !result.protection?.request) return result
          this.parkForOverride(task.id, toolArgs, result.protection)
          return null
        })
        const done = this.workspace.getTask(input.task_id)
        const status = done?.status ?? 'cancelled'
        return { result: JSON.stringify({
          task_id: input.task_id, status,
          ...(status === 'completed' ? { result: done?.result } : status === 'failed' ? { error: done?.error } : {}),
        }) }
      }
      case 'deny': {
        const reason = input.reason ?? 'Denied'
        // The owner's no, or that of code the owner authorized to answer; not an agent that withdraws its own call.
        const ownerText = byOwner && !!input.reason?.trim()
        // An executor-managed one says so itself.
        if (ownerText && !task.executor_managed) ownerWrote(this.config.id, 'feedback')
        if (privileged) noteHostProgramRefusal(this.config.id, protection, ownerText)
        this.workspace.updateTaskStatus(input.task_id, 'denied', undefined, reason)
        // Executor-managed: signal the executor to reject. The reason rides
        // along as feedback so the agent sees WHY in the in-band tool error,
        // not just that it was denied. An executor that held the request also
        // reports the outcome where that is due (see resolveHilTask).
        const held = task.executor_managed
          && this.onHilApproved?.(input.task_id, false, undefined, input.reason, byOwner) === true
        if (!held) this.onTaskCompleted?.(input.task_id, task.tool, 'denied', undefined, reason)
        return { result: JSON.stringify({ task_id: input.task_id, status: 'denied', reason }) }
      }
      case 'pending_approval': {
        this.workspace.updateTaskStatus(input.task_id, 'pending_approval')
        return { result: JSON.stringify({ task_id: input.task_id, status: 'pending_approval' }) }
      }
    }
  }

  /**
   * Handle loop_inject — persist audited code-authored user context, then queue
   * it for the active AgentSession's next safe model boundary. Context never
   * lands between an assistant tool_use and its matching user tool_result.
   */
  private handleEmitEvent(args: unknown): AdfCallResult {
    const input = args as { event_type?: unknown; payload?: unknown }
    if (typeof input.event_type !== 'string' || input.event_type.length === 0) {
      return { error: 'emit_event requires event_type: string', errorCode: 'INVALID_INPUT' }
    }
    if (!input.event_type.startsWith('custom.')) {
      return {
        error: 'emit_event event_type must start with "custom." — the custom.* namespace is reserved for agent-authored events.',
        errorCode: 'INVALID_EVENT_TYPE'
      }
    }
    const payload = (input.payload && typeof input.payload === 'object') ? input.payload as Record<string, unknown> : {}
    emitUmbilicalEvent({
      event_type: input.event_type,
      payload
    })
    return { result: `Emitted ${input.event_type}.` }
  }

  /** Report only identity protection state for code preflights. Never returns
   * identity values, envelope descriptors, slots, or key material. */
  private handleIdentityStatus(): AdfCallResult {
    try {
      const result = {
        envelopes: {
          identity: this.workspace.getEnvelopeState('identity'),
          credentials: this.workspace.getEnvelopeState('credentials'),
        },
        password_protected: this.workspace.isPasswordProtected(),
      }
      this.logCall('info', 'identity_status', null, `Read identity envelope state (credentials=${result.envelopes.credentials})`)
      return { result }
    } catch (err) {
      return { error: `identity_status failed: ${err instanceof Error ? err.message : String(err)}`, errorCode: 'READ_ERROR' }
    }
  }

  private handleLoopInject(args: unknown): AdfCallResult {
    const input = args as { content?: unknown; role?: unknown; category?: unknown; key?: unknown }

    if (typeof input?.content !== 'string' || input.content.length === 0) {
      return {
        error: 'loop_inject requires a "content" string parameter',
        errorCode: 'INVALID_INPUT'
      }
    }

    const maxChars = Math.max(1, (this.config.limits?.max_tool_result_tokens ?? 16000) * 3)
    if (input.content.length > maxChars) {
      return {
        error: `loop_inject content exceeds the ${maxChars.toLocaleString()} character limit`,
        errorCode: 'INVALID_INPUT'
      }
    }

    // v1 deliberately accepts only code-authored *user context*. Letting code
    // forge system instructions or a tool exchange would weaken role/HIL
    // boundaries and can produce provider-invalid tool pairings. Assistant text
    // needs a separate, explicitly synthetic protocol if it ever proves useful.
    if (input.role !== undefined && input.role !== 'user') {
      return {
        error: 'loop_inject only supports role: "user". Synthetic assistant, system, and tool-call messages are not supported.',
        errorCode: 'INVALID_INPUT'
      }
    }

    const category = input.category === undefined ? 'loop_inject' : input.category
    if (typeof category !== 'string' || !/^[a-z][a-z0-9_.-]{0,63}$/.test(category)) {
      return {
        error: 'loop_inject category must match /^[a-z][a-z0-9_.-]{0,63}$/',
        errorCode: 'INVALID_INPUT'
      }
    }

    // Provenance is runtime-derived, not caller-supplied: agent code must not
    // be able to forge a system/lambda/owner identity in the durable audit.
    const origin = currentSourceOrUnknown()

    const key = input.key
    if (key !== undefined && (typeof key !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(key))) {
      return {
        error: 'loop_inject key contains unsupported characters',
        errorCode: 'INVALID_INPUT'
      }
    }

    try {
      const text = `[Context: ${category} | loop_inject=v2 | origin=${origin}${key ? ` | key=${key}` : ''}] ${input.content}`
      const loopSeq = this.workspace.appendToLoop('user', [{ type: 'text', text }])
      const injection: QueuedContextInjection = { role: 'user', text, category, origin, seq: loopSeq, ...(key ? { key } : {}) }
      this.session?.queueContextInjection(injection)
      try { this.onContextInjected?.(contextInjectedEvent(injection)) } catch { /* render is best-effort */ }
      return { result: `Queued ${category} context for the next model boundary (${input.content.length} chars).` }
    } catch (err) {
      const errorMsg = `loop_inject failed: ${err instanceof Error ? err.message : String(err)}`
      this.logCall('error', 'loop_inject', null, errorMsg.slice(0, 200))
      return { error: errorMsg, errorCode: 'INTERNAL_ERROR' }
    }
  }

  /**
   * Handle get_identity — read a value from adf_identity (respects code_access flag).
   * Never falls back to app-level settings — only agent-owned keys are accessible.
   */
  private handleGetIdentity(args: unknown): AdfCallResult {
    const input = args as { purpose?: string }

    // No purpose → list accessible identity key purposes
    if (!input.purpose) {
      try {
        const entries = this.workspace.listIdentityEntries()
        const purposes = entries.map((e) => ({
          purpose: e.purpose,
          encrypted: e.encrypted,
        }))
        this.logCall('info', 'get_identity', '(list)', `Listed ${purposes.length} identity entries`)
        return { result: purposes }
      } catch {
        return { result: [] }
      }
    }

    if (typeof input.purpose !== 'string') {
      return { error: 'get_identity "purpose" must be a string', errorCode: 'INVALID_INPUT' }
    }

    if (!this.resolveIdentity) {
      return { error: 'Identity resolution not available', errorCode: 'NOT_CONFIGURED' }
    }

    const value = this.resolveIdentity(input.purpose)
    if (value === null) {
      return {
        error: `Identity "${input.purpose}" not found or not accessible from code`,
        errorCode: 'NOT_FOUND'
      }
    }

    this.logCall('info', 'get_identity', input.purpose, `Identity accessed from code`)
    return { result: value, raw: true }
  }

  /**
   * Store a value in the agent's identity keystore from code.
   * Used by agents to store MCP server credentials, API keys, etc.
   * Keys created here get code_access enabled so the agent can read them
   * back with get_identity; keys that already exist keep their current
   * code_access flag (a user's revoke is not undone by an overwrite).
   */
  private handleSetIdentity(args: unknown): AdfCallResult {
    const input = args as { purpose?: string; value?: string }

    if (!input.purpose || typeof input.purpose !== 'string') {
      return { error: 'set_identity requires a "purpose" string parameter', errorCode: 'INVALID_INPUT' }
    }
    if (input.value === undefined || typeof input.value !== 'string') {
      return { error: 'set_identity requires a "value" string parameter', errorCode: 'INVALID_INPUT' }
    }

    // Reserved runtime purposes (sealed OAuth tokens, credential files) are
    // governed by owner policy — LOCKED by default (mcpRuntimeIdentityAccess).
    // This is a lock the owner holds, not a permanent restriction: an agent may
    // not write these unless the owner grants identity access. Locked-by-default
    // also stops an agent pre-seeding a code-readable row that a later seal
    // would poison, or overwriting a live grant.
    if (isReservedMcpRuntimePurpose(input.purpose) && !mcpRuntimeIdentityAccess(input.purpose).writeUnlocked) {
      this.logCall('warn', 'set_identity', input.purpose, 'Blocked: reserved MCP runtime identity is locked by owner policy')
      return {
        error: `"${input.purpose}" is a runtime-managed MCP identity, locked by owner policy — an agent may not write it unless the owner grants identity access. This is a policy lock, not a permanent restriction.`,
        errorCode: 'IDENTITY_LOCKED',
      }
    }

    const limited = this.networks.identityRefusal(this.config.id, input.purpose)
    if (limited) return { error: limited, errorCode: 'IDENTITY_LOCKED' }

    // Runtime-owned key material (crypto:signing/envelope/kdf) is never
    // code-writable — overwriting it would let an agent swap its own identity
    // or wedge its envelopes. This is an integrity invariant, not owner policy.
    if (isCodeForbiddenIdentityWrite(input.purpose)) {
      this.logCall('warn', 'set_identity', input.purpose, 'Blocked: crypto:* key material is not code-writable')
      return {
        error: `"${input.purpose}" is runtime-managed key material (crypto:*) and cannot be written from agent code.`,
        errorCode: 'IDENTITY_FORBIDDEN',
      }
    }

    try {
      this.workspace.setIdentityFromCode(input.purpose, input.value)
      this.logCall('info', 'set_identity', input.purpose, 'Identity stored from code')
      return { result: { success: true, purpose: input.purpose } }
    } catch (err) {
      return { error: `Failed to store identity: ${err instanceof Error ? err.message : String(err)}`, errorCode: 'WRITE_ERROR' }
    }
  }

  /** attestation_list — read this agent's attestations (public by design). */
  private handleAttestationList(): AdfCallResult {
    try {
      return { result: readAdfAttestations(this.workspace) }
    } catch (err) {
      return { error: `Failed to list attestations: ${err instanceof Error ? err.message : String(err)}`, errorCode: 'READ_ERROR' }
    }
  }

  /**
   * attestation_add — store a peer-issued attestation about THIS agent.
   * Validation (signature, subject binding, reserved roles, dedupe) lives in
   * addPeerAttestation.
   */
  private handleAttestationAdd(args: unknown): AdfCallResult {
    const input = args as { attestation?: AlfAttestation }
    if (!input?.attestation || typeof input.attestation !== 'object') {
      return { error: 'attestation_add requires an "attestation" object parameter', errorCode: 'INVALID_INPUT' }
    }
    try {
      const result = addPeerAttestation(this.workspace, input.attestation, this.workspace.getDid() ?? '')
      if (!result.ok) {
        this.logCall('warn', 'attestation_add', input.attestation.role ?? null, `Rejected: ${result.error}`)
        return { error: result.error, errorCode: 'INVALID_INPUT' }
      }
      this.logCall('info', 'attestation_add', input.attestation.role, `Stored attestation from ${input.attestation.issuer}`)
      return { result: { success: true } }
    } catch (err) {
      return { error: `Failed to add attestation: ${err instanceof Error ? err.message : String(err)}`, errorCode: 'WRITE_ERROR' }
    }
  }

  /**
   * attestation_issue — sign an attestation about another DID with this
   * agent's key. Returned, not stored: attestations live with their subject.
   * Restricted to authorized code by default (restricted_methods).
   */
  private handleAttestationIssue(args: unknown): AdfCallResult {
    const input = args as { subject?: string; role?: string; scope?: string; expires_at?: string; claims?: unknown }
    if (!input?.subject || typeof input.subject !== 'string') {
      return { error: 'attestation_issue requires a "subject" DID parameter', errorCode: 'INVALID_INPUT' }
    }
    if (!input.role || typeof input.role !== 'string') {
      return { error: 'attestation_issue requires a "role" string parameter', errorCode: 'INVALID_INPUT' }
    }
    const signingKey = this.getSigningKey?.() ?? null
    if (!signingKey) {
      return { error: 'Signing key unavailable — the agent has no identity keys or the keystore is locked', errorCode: 'NOT_CONFIGURED' }
    }
    try {
      const result = issuePeerAttestation(this.workspace, {
        subject: input.subject,
        role: input.role,
        scope: input.scope,
        expires_at: input.expires_at,
        ...(input.claims !== undefined ? { claims: input.claims } : {})
      }, signingKey)
      if (!result.ok) {
        this.logCall('warn', 'attestation_issue', input.role, `Rejected: ${result.error}`)
        return { error: result.error, errorCode: 'INVALID_INPUT' }
      }
      this.logCall('info', 'attestation_issue', input.role, `Issued "${input.role}" attestation for ${input.subject}`)
      return { result: result.attestation }
    } catch (err) {
      return { error: `Failed to issue attestation: ${err instanceof Error ? err.message : String(err)}`, errorCode: 'WRITE_ERROR' }
    }
  }

  /**
   * Handle authorize_file — set the authorized flag on a file.
   * Only callable from authorized code (gateway pattern).
   */
  private handleAuthorizeFile(args: unknown): AdfCallResult {
    const input = args as { path?: string; authorized?: boolean }
    if (!input.path || typeof input.path !== 'string') {
      return { error: 'authorize_file requires a "path" string parameter', errorCode: 'INVALID_INPUT' }
    }

    const authorized = input.authorized !== false // default true
    try {
      const success = this.workspace.setFileAuthorized(input.path, authorized)
      if (!success) {
        return { error: `File "${input.path}" not found`, errorCode: 'NOT_FOUND' }
      }
      this.logCall('info', 'authorize_file', input.path, `File ${authorized ? 'authorized' : 'deauthorized'} from code`)
      return { result: JSON.stringify({ success: true, path: input.path, authorized }) }
    } catch (err) {
      return { error: `Failed to authorize file: ${err instanceof Error ? err.message : String(err)}`, errorCode: 'WRITE_ERROR' }
    }
  }

  /** Authorized-code bypass: write to any meta key, ignoring protection. */
  private handleAuthorizedSetMeta(args: unknown): AdfCallResult {
    const input = args as { key?: string; value?: string; inc?: boolean; delta?: number; protection?: string }
    if (!input.key || typeof input.key !== 'string') {
      return { error: 'sys_set_meta requires a "key" string parameter', errorCode: 'INVALID_INPUT' }
    }
    // Legacy shape: { delta: number } instead of { value, inc: true }. Stored
    // authorized-code snippets get re-run, so keep accepting it.
    let delta: number | undefined
    if (input.delta !== undefined && input.value === undefined) {
      if (typeof input.delta !== 'number') {
        return { error: 'sys_set_meta "delta" must be a number', errorCode: 'INVALID_INPUT' }
      }
      delta = input.delta
    } else {
      if (input.value === undefined) {
        return { error: 'sys_set_meta requires a "value" string parameter (set inc: true for an atomic add)', errorCode: 'INVALID_INPUT' }
      }
      if (typeof input.value !== 'string') {
        return { error: 'sys_set_meta "value" must be a string', errorCode: 'INVALID_INPUT' }
      }
      if (input.inc === true) {
        delta = Number(input.value)
        if (!Number.isFinite(delta)) {
          return { error: `sys_set_meta with inc: true requires a numeric value, got "${input.value}"`, errorCode: 'INVALID_INPUT' }
        }
      }
    }
    const protection = (input.protection as MetaProtectionLevel) || undefined
    if (protection && !META_PROTECTION_LEVELS.includes(protection)) {
      return { error: `Invalid protection level "${protection}". Valid: ${META_PROTECTION_LEVELS.join(', ')}`, errorCode: 'INVALID_INPUT' }
    }
    try {
      if (delta !== undefined) {
        const next = this.workspace.incrementMeta(input.key, delta, protection)
        if (next === null) {
          return { error: `Cannot add to "${input.key}": the stored value is not numeric`, errorCode: 'INVALID_INPUT' }
        }
        this.logCall('info', 'authorized_set_meta', input.key, `Authorized atomic add of ${delta} to "${input.key}"`)
        return { result: `OK: ${input.key} = ${next}` }
      }
      this.workspace.setMeta(input.key, input.value as string, protection)
      this.logCall('info', 'authorized_set_meta', input.key, `Authorized write to "${input.key}"`)
      return { result: 'OK' }
    } catch (err) {
      return { error: `Failed to set meta: ${err instanceof Error ? err.message : String(err)}`, errorCode: 'WRITE_ERROR' }
    }
  }

  /** Authorized-code bypass: delete any meta key, ignoring protection. */
  private handleAuthorizedDeleteMeta(args: unknown): AdfCallResult {
    const input = args as { key?: string }
    if (!input.key || typeof input.key !== 'string') {
      return { error: 'sys_delete_meta requires a "key" string parameter', errorCode: 'INVALID_INPUT' }
    }
    try {
      const deleted = this.workspace.deleteMeta(input.key)
      this.logCall('info', 'authorized_delete_meta', input.key, `Authorized delete of "${input.key}"`)
      return { result: deleted ? 'OK' : `Key "${input.key}" not found.` }
    } catch (err) {
      return { error: `Failed to delete meta: ${err instanceof Error ? err.message : String(err)}`, errorCode: 'WRITE_ERROR' }
    }
  }

  /** Authorized-code only: change meta key protection level. */
  private handleSetMetaProtection(args: unknown): AdfCallResult {
    const input = args as { key?: string; protection?: string }
    if (!input.key || typeof input.key !== 'string') {
      return { error: 'set_meta_protection requires a "key" string parameter', errorCode: 'INVALID_INPUT' }
    }
    if (!input.protection || !META_PROTECTION_LEVELS.includes(input.protection as MetaProtectionLevel)) {
      return { error: `set_meta_protection requires a "protection" parameter. Valid: ${META_PROTECTION_LEVELS.join(', ')}`, errorCode: 'INVALID_INPUT' }
    }
    try {
      const success = this.workspace.setMetaProtection(input.key, input.protection as MetaProtectionLevel)
      if (!success) {
        return { error: `Key "${input.key}" not found`, errorCode: 'NOT_FOUND' }
      }
      this.logCall('info', 'set_meta_protection', input.key, `Protection set to "${input.protection}"`)
      return { result: 'OK' }
    } catch (err) {
      return { error: `Failed to set meta protection: ${err instanceof Error ? err.message : String(err)}`, errorCode: 'WRITE_ERROR' }
    }
  }

  /** Authorized-code only: change file protection level. */
  private handleSetFileProtection(args: unknown): AdfCallResult {
    const input = args as { path?: string; protection?: string }
    if (!input.path || typeof input.path !== 'string') {
      return { error: 'set_file_protection requires a "path" string parameter', errorCode: 'INVALID_INPUT' }
    }
    if (!input.protection || !FILE_PROTECTION_LEVELS.includes(input.protection as FileProtectionLevel)) {
      return { error: `set_file_protection requires a "protection" parameter. Valid: ${FILE_PROTECTION_LEVELS.join(', ')}`, errorCode: 'INVALID_INPUT' }
    }
    try {
      const success = this.workspace.setFileProtection(input.path, input.protection as FileProtectionLevel)
      if (!success) {
        return { error: `File "${input.path}" not found`, errorCode: 'NOT_FOUND' }
      }
      this.logCall('info', 'set_file_protection', input.path, `Protection set to "${input.protection}"`)
      return { result: 'OK' }
    } catch (err) {
      return { error: `Failed to set file protection: ${err instanceof Error ? err.message : String(err)}`, errorCode: 'WRITE_ERROR' }
    }
  }

  /**
   * Execute a tool asynchronously from a lambda context (fire-and-forget) as
   * task `taskId`, through runTask.
   */
  private async executeAsyncToolFromLambda(taskId: string, method: string, args: unknown, authorized: boolean): Promise<void> {
    await runTask(this.workspace, taskId, method, (...a) => this.onTaskCompleted?.(...a), async (signal) => {
      const toolArgs = authorized && args && typeof args === 'object'
        ? { ...(args as Record<string, unknown>), _authorized: true }
        : args
      const result = await this.toolRegistry.executeTool(method, toolArgs, this.workspace, { signal, taskId })

      // Protection denial from unauthorized code → park the task as a pending
      // override approval instead of failing.
      if (result.isError && asksOwner(result.protection, authorized)) {
        this.parkForOverride(taskId, args, withAskingApp(result.protection))
        return null
      }
      return result
    })
  }

  /**
   * The __protection marker in the stored args tells the deferred-approve
   * branch of handleTaskResolve to inject the one-time bypass;
   * requires_authorization stops the same unauthorized code from approving its
   * own override.
   */
  private parkForOverride(taskId: string, args: unknown, protection: ProtectionDenial): void {
    const { _protection_override: _used, ...rest } = (args ?? {}) as Record<string, unknown>
    const stored = { ...rest, __protection: protection }
    this.workspace.updateTaskArgs(taskId, JSON.stringify(stored))
    this.workspace.setTaskApprovalMeta(taskId, JSON.stringify({ reason: 'protection', protection }))
    this.workspace.setTaskRequiresAuthorization(taskId, true)
    this.workspace.updateTaskStatus(taskId, 'pending_approval')
  }

  /** Get the list of enabled tool names for proxy fast-fail */
  getEnabledToolNames(): string[] {
    const ce = { ...CODE_EXECUTION_DEFAULTS, ...this.config.code_execution }
    const ceMethods = (Object.keys(ce) as (keyof CodeExecutionConfig)[])
      .filter(k => ce[k])
    return this.config.tools
      .filter(t => t.enabled || t.restricted) // include disabled restricted tools (authorized code can call)
      .map(t => t.name)
      .concat(ceMethods, AUTHORIZED_CODE_METHODS)
  }

  /** Get the list of HIL tool names for proxy fast-fail (enabled + restricted = HIL from code) */
  getHilToolNames(): string[] {
    return this.config.tools
      .filter(t => t.enabled && toolIsRestricted(t.name, this.config))
      .map(t => t.name)
  }

  /**
   * Schemas for code-execution-only methods (model_invoke, sys_lambda, etc.).
   * Used by the UI to show schema modals — kept alongside the implementation
   * so changes stay in sync.
   */
  static getCodeExecutionSchemas(): Record<string, { name: string; description: string; input_schema: Record<string, unknown> }> {
    return {
      model_invoke: {
        name: 'model_invoke',
        description: 'Direct LLM call with a messages array (or a "prompt" string shorthand — one of the two is required). No tools or streaming. Returns the model\'s text response.',
        input_schema: {
          type: 'object',
          properties: {
            messages: {
              type: 'array',
              description: 'Array of messages. System messages must appear first, before any user/assistant messages. Required unless "prompt" is given.',
              items: {
                type: 'object',
                properties: {
                  role: { type: 'string', enum: ['system', 'user', 'assistant'] },
                  content: { description: 'String or array of content blocks (text, image_url, input_audio, video_url)' }
                },
                required: ['role', 'content']
              }
            },
            prompt: { type: 'string', description: 'Shorthand for a single user message — used only when "messages" is omitted' },
            system: { type: 'string', description: 'Shorthand system message, prepended when "prompt" is used' },
            model: { type: 'string', description: 'Override model ID (uses agent\'s configured model if omitted)' },
            temperature: { type: 'number', description: 'Sampling temperature (default: the agent\'s model.temperature; unset: not sent)' },
            max_tokens: { type: 'number', description: 'Max output tokens (default: the agent\'s configured cap, else the model\'s own limit)' },
            top_p: { type: 'number', description: 'Nucleus sampling top-p' },
            provider_params: { type: 'object', description: 'Provider-specific parameters' }
          },
          required: []
        }
      },
      sys_lambda: {
        name: 'sys_lambda',
        description: 'Execute a lambda function from a file in the ADF workspace. Supports circular call detection.',
        input_schema: {
          type: 'object',
          properties: {
            source: { type: 'string', description: 'File path with optional function name: "path/file.ts:functionName" (defaults to "main")' },
            args: { type: 'object', description: 'Arguments passed to the lambda function' }
          },
          required: ['source']
        }
      },
      task_resolve: {
        name: 'task_resolve',
        description: 'Approve, deny, or escalate an intercepted task (pending or pending_approval status). Needs authorized code by default (code_execution.restricted_methods).',
        input_schema: {
          type: 'object',
          properties: {
            task_id: { type: 'string', description: 'ID of the task to resolve' },
            action: { type: 'string', enum: ['approve', 'deny', 'pending_approval'], description: 'Resolution action' },
            reason: { type: 'string', description: 'Reason for denial (used when action is "deny")' },
            modified_args: { type: 'object', description: 'Override tool arguments when approving (uses original args if omitted)' },
            requires_authorization: { type: 'boolean', description: 'true: only the owner or authorized code can approve this task from now on. It cannot be unset.' }
          },
          required: ['task_id', 'action']
        }
      },
      loop_inject: {
        name: 'loop_inject',
        description: 'Queue code-authored user context for the next safe model boundary.',
        input_schema: {
          type: 'object',
          properties: {
            content: { type: 'string', description: 'Text content to inject into the loop' },
            role: { type: 'string', enum: ['user'], description: 'Optional explicit role. Only user context is supported.' },
            category: { type: 'string', description: 'Lowercase context category for audit and UI.' },
            key: { type: 'string', description: 'Optional mutable-state key. Coalesces pending updates and rehydrates only the latest keyed value after restart.' }
          },
          required: ['content']
        }
      },
      identity_status: {
        name: 'identity_status',
        description: 'Read identity and credentials envelope state without exposing values, slots, or key material.',
        input_schema: {
          type: 'object',
          properties: {}
        }
      },
      get_identity: {
        name: 'get_identity',
        description: 'Read a value from adf_identity, or list all keys if no purpose given. Call with no args to see available identity entries.',
        input_schema: {
          type: 'object',
          properties: {
            purpose: { type: 'string', description: 'The identity key/purpose to look up. Omit to list all available keys.' }
          }
        }
      },
      set_identity: {
        name: 'set_identity',
        description: 'Store a value in adf_identity. Use for MCP credentials (purpose: "mcp:<serverName>:<key>"), API keys, or other secrets. New keys are readable back via get_identity; existing keys keep their current code_access setting.',
        input_schema: {
          type: 'object',
          properties: {
            purpose: { type: 'string', description: 'The identity key/purpose (e.g. "mcp:garmin:GARMIN_EMAIL")' },
            value: { type: 'string', description: 'The value to store' }
          },
          required: ['purpose', 'value']
        }
      },
      emit_event: {
        name: 'emit_event',
        description: 'Emit a custom umbilical event. event_type must start with "custom." — the custom.* namespace is reserved for agent-authored events. Payload is arbitrary JSON-serializable data.',
        input_schema: {
          type: 'object',
          properties: {
            event_type: { type: 'string', description: 'Event type, must start with "custom." (e.g. "custom.order_placed")' },
            payload: { description: 'Arbitrary JSON-serializable payload to attach to the event' }
          },
          required: ['event_type']
        }
      },
      attestation_list: {
        name: 'attestation_list',
        description: 'List this agent\'s attestations (signed certificates about its DID): runtime-issued owner/operator/clone proofs plus any stored peer attestations. No arguments.',
        input_schema: {
          type: 'object',
          properties: {}
        }
      },
      attestation_add: {
        name: 'attestation_add',
        description: 'Store a peer-issued attestation about THIS agent (e.g. a membership cert a group leader signed via attestation_issue). Validated before storing: signature must verify against the issuer DID, subject must be this agent\'s current DID, reserved roles (owner/operator/runtime/clone/rotation) are rejected, and duplicates (same signature) are ignored.',
        input_schema: {
          type: 'object',
          properties: {
            attestation: {
              type: 'object',
              description: 'The complete signed attestation object, exactly as returned by the issuer\'s attestation_issue (v2 signs every field, so pass it unchanged)',
              properties: {
                v: { type: 'number', description: 'Format version: 2 for certs issued now (every field signed); absent on older v1 certs' },
                issuer: { type: 'string', description: 'DID of the signer' },
                subject: { type: 'string', description: 'This agent\'s DID' },
                role: { type: 'string', description: 'What the issuer asserts (e.g. "member", "reviewer") — reserved roles rejected' },
                issued_at: { type: 'string', description: 'ISO 8601 timestamp' },
                expires_at: { type: 'string', description: 'Optional ISO 8601 expiry' },
                scope: { type: 'string', description: 'Optional qualifier (e.g. group or project identifier)' },
                claims: { type: 'object', description: 'Optional JSON the issuer signed with the cert' },
                signature: { type: 'string', description: 'Issuer\'s Ed25519 signature over the canonical payload' }
              },
              required: ['issuer', 'subject', 'role', 'issued_at', 'signature']
            }
          },
          required: ['attestation']
        }
      },
      attestation_issue: {
        name: 'attestation_issue',
        description: 'Sign an attestation about ANOTHER agent\'s DID with this agent\'s key. The signed cert is returned, not stored — send it to the subject, who stores it via attestation_add. Reserved roles and self-attestation are rejected. A deliberate trust act: restricted to authorized code by default.',
        input_schema: {
          type: 'object',
          properties: {
            subject: { type: 'string', description: 'DID of the agent being attested (did:key:..., not this agent)' },
            role: { type: 'string', description: 'What is being asserted (e.g. "member", "reviewer") — reserved roles rejected' },
            scope: { type: 'string', description: 'Optional qualifier (e.g. group or project identifier)' },
            expires_at: { type: 'string', description: 'Optional ISO 8601 expiry' },
            claims: { type: 'object', description: 'Optional JSON object signed with the cert (at most 4096 bytes as canonical JSON, 8 levels deep, plain JSON values only). The runtime does not interpret it; namespace the keys, e.g. {"org.example/membership": {"tier": "editor"}}' }
          },
          required: ['subject', 'role']
        }
      }
    }
  }
}
