import { AgentNetworks } from '../services/agent-network'
import { NETWORK_FILE, type NetworkRule } from '../../shared/utils/agent-network'
import { AdfCallHandler } from './adf-call-handler'
import { SystemScopeHandler } from './system-scope-handler'
import { assembleAgent, type AssembledAgent } from './assemble-agent'
import { join } from 'path'
import { ToolRegistry } from '../tools/tool-registry'
import { registerBuiltInTools } from '../tools/built-in/register-built-in-tools'
import {
  ComputeExecTool,
  FsTransferTool,
  SysCodeTool,
  NpmInstallTool,
  NpmUninstallTool,
  SysLambdaTool,
  SysFetchTool,
  SysGetConfigTool,
  StreamBindTool,
  StreamUnbindTool,
  StreamBindingsTool,
  McpInstallTool,
  McpRestartTool,
  McpUninstallTool,
  buildToolDiscovery,
  type McpConnectOutcome,
} from '../tools/built-in'
import { StreamBindingManager } from './stream-binding-manager'
import { registerMcpConnector } from './mcp-connectors'
import { createMcpServerStart, mcpRegistrations, type McpConnectOpts, type OAuthReadiness } from './mcp-server-start'
import { createUmbilicalResources } from './umbilical-lifecycle'
import { isolatedContainerName, containerAgentHome } from '../services/podman.service'
import { resolveHostEnv } from '../services/host-exec.service'
import { HostBindingGrants } from '../services/host-binding-grants'
import { McpAccessGrants } from '../services/mcp-access-grants'
import { accessProblem, agentServerUses, hasVariables, McpAccessError, type AgentIdentity } from '../services/mcp-access'
import type { WsConnectionManager } from '../services/ws-connection-manager'
import type { PodmanService } from '../services/podman.service'
import type { CodeSandboxService } from './code-sandbox'
import { configIdOwner } from './sandbox-id'
import type { SandboxPackagesService } from '../services/sandbox-packages.service'
import type { LLMProvider } from '../providers/provider.interface'
import type { AgentExecutor } from './agent-executor'
import type { AdfWorkspace } from '../adf/adf-workspace'
import type { AgentConfig, McpServerConfig, McpToolInfo } from '../../shared/types/adf-v02.types'
import type { SysUpdateConfigTool } from '../tools/built-in/sys-update-config.tool'
import { executionTargetsFromSettings } from '../../shared/utils/execution-target-settings'
import { buildComputeCapabilities, liveComputeCapabilities, type ComputeCapabilityInputs } from '../tools/built-in/compute-capabilities'
import type { RuntimeSettingsStore } from './runtime-service'
import { McpClientManager } from '../services/mcp-client-manager'
import { createScratchDir, removeScratchDir } from '../utils/scratch-dir'
import { PackageResolver } from '../services/mcp-package-resolver'
import { captureEnvSchema } from '../services/mcp-spawn-utils'
import type { UvxPackageResolver } from '../services/uvx-package-resolver'
import type { UvManager } from '../services/uv-manager'
import { prepareAgentMcpContainer, ComputeUnavailableError } from '../services/mcp-container-ready'
import { computeRoutingSettings, type ComputeSettings } from '../services/container-routing'
import { resolveContainerCommand } from '../services/container-command-resolver'
import { syncDiscoveredMcpTools, registerMcpTools, storedMcpToolsAreCurrent, resyncServerTools, planMcpReconcile, isRoutableMcpServer, restrictToolsOfServersNotSetUp, mcpConnectionHash, MCP_TOOLS_READ_WITH_META_KEY } from '../services/mcp-tool-sync'
import { McpTool } from '../tools/mcp-tool'
import type { McpServerRegistration } from '../../shared/types/ipc.types'
import { oauthClientOpts, ownerClientFile, ownerClientResolver, registrationAppEnv, shownMcpUrl, type McpHttpOAuthClientOpts } from '../../shared/utils/mcp-config'
import { ChannelAdapterManager, createUnavailableAdapter } from '../services/channel-adapter-manager'
import type { AdapterRegistration, ChannelAdapter, CreateAdapterFn } from '../../shared/types/channel-adapter.types'
import { getEnabledAgentAdapterConfig, withAgentEnabledAdapterRegistrations, withBuiltInAdapterRegistrations } from '../../shared/constants/adapter-registry'
import { loadBuiltInAdapter } from '../adapters/built-in-loaders'
import { StartupQueue, serialQueue, withDeadline } from '../utils/concurrency'
import { createHeadlessMcpAuthPreflight, type McpAuthPreflightRunner } from '../services/mcp-auth-preflight'
import { materializeCredentialFiles, writeBackCredentialFiles, containerCredentialTarget, type CredentialFileTarget } from '../services/mcp-credential-files'
import { inheritableEnv } from '../utils/child-env'
import { mcpHostHomeEnv, mcpServerContainerHome, mcpServerCredentials, mcpServerHostHome } from '../services/mcp-server-home'
import { AgentKeystoreOAuthStore, oauthKeystorePurpose, type McpAppOAuthStore } from '../services/mcp-oauth-store'
import { buildOAuthProviderFactory, gateInteractiveOAuthSignIn, MCP_OAUTH_AUTHORIZE_APPROVAL } from '../services/mcp-oauth-connect'
import { ownerClientReady, runMcpHttpOAuthFlow, type McpHttpOAuthIO } from '../services/mcp-http-oauth'
import { canonicalizeServerUrl, type McpOAuthRecord, type McpOAuthStore } from '../services/mcp-oauth.types'
import { ensureCoreToolDeclarations } from './core-tool-declarations'
import { applyConfigSection } from './config-apply'
import { emitAgentConfigChanged, emitAgentDerivedKeyChanged } from './agent-runtime-signals'
import { liveExecutionTimeout } from './live-execution-timeout'

/**
 * Per-agent budget for connecting all MCP servers. A hung server previously
 * stalled agent start for up to 120s x 3 retries; past this budget the agent
 * starts degraded and the MCP auto-restart machinery recovers in background.
 */
const MCP_CONNECT_BUDGET_MS = 25_000

export interface AgentRuntimeBuilderOptions {
  settings?: RuntimeSettingsStore
  networks: AgentNetworks
  codeSandboxService?: CodeSandboxService | null
  /** Backs npm_install / npm_uninstall. Absent = those tools are not offered. */
  sandboxPackagesService?: SandboxPackagesService | null
  podmanService?: PodmanService | null
  wsConnectionManager?: WsConnectionManager | null
  mcpPackageResolver?: PackageResolver
  adapterPackageResolver?: PackageResolver
  uvxPackageResolver?: UvxPackageResolver | null
  uvManager?: UvManager | null
  basePrompt?: string
  toolPrompts?: Record<string, string>
  compactionPrompt?: string
  /**
   * Interactive-auth preflight for agent-installed MCP servers. Defaults to
   * the headless runner (best-effort browser open + wait for the auth
   * subcommand to exit); hosts with a UI can inject an interactive runner.
   */
  mcpAuthPreflight?: McpAuthPreflightRunner
  /**
   * Appended to the locked-credentials-envelope error so headless hosts can
   * name their concrete recovery path (the daemon points at its public-key
   * file and the Studio trusted-daemon-keys setting).
   */
  credentialEnvelopeLockedHint?: string
  /**
   * App-level MCP OAuth token store (the daemon's counterpart of Studio's
   * `mcpOauthCredentials`), for servers in Settings. When set, a token signed
   * in at app level is sealed into the agent before an http+oauth connect
   * (Studio's capture-on-attach), and an interactive sign-in stores into it
   * first. Absent, or for an agent's own server: the agent keystore is the
   * only store.
   */
  mcpOAuthAppStore?: McpAppOAuthStore | null
  /** Interactive HTTP-OAuth flow runner. Tests inject a fake; defaults to runMcpHttpOAuthFlow. */
  mcpHttpOAuthFlow?: typeof runMcpHttpOAuthFlow
}

export interface BuildAgentRuntimeOptions {
  workspace: AdfWorkspace
  filePath: string | null
  config: AgentConfig
  provider: LLMProvider
  restoreLoop?: boolean
  /** Register the runtime while its initial tool connections warm up. */
  autostart?: boolean
  /** The host's provider for a config, as its owner save builds it: main's after a config change selects another provider, model_invoke's and loop overrides'. */
  createProvider?: (config: AgentConfig) => LLMProvider
  /**
   * Legacy-password derived key when the host already holds one (an agent
   * unlocked before start). Later unlocks go through applyDerivedKey.
   */
  derivedKey?: Buffer | null
  /**
   * Prompt settings as the host read them for this start, so a settings change
   * applies to the next start.
   * Absent: the prompts the builder was constructed with.
   */
  prompts?: AgentRuntimePrompts
}

/** The three prompt settings an agent is assembled with. */
export interface AgentRuntimePrompts {
  basePrompt: string
  /** The settings' app system prompt, read each turn (an edit applies at the next turn). */
  basePromptSource?: () => unknown
  toolPrompts: Record<string, string>
  compactionPrompt?: string
}

/** What applyDerivedKey restarted so its credentials take effect. */
export interface DerivedKeyApplyResult {
  /** False when the agent was not built by this builder (nothing to update). */
  applied: boolean
  /** Channel adapters restarted with credentials that needed the key. */
  adaptersRestarted: string[]
  /** MCP servers reconnected with credentials that needed the key. */
  mcpReconnected: string[]
}

/** Mutable cell the per-agent closures read, so an unlock reaches every consumer. */
interface DerivedKeyRef {
  current: Buffer | null
}

/** Per-agent state the builder keeps for post-build operations. */
interface BuiltAgentState {
  workspace: AdfWorkspace
  label: string
  keyRef: DerivedKeyRef
  mcpManager: McpClientManager | null
  adapterManager: ChannelAdapterManager | null
  connectMcpServer: (serverName: string, reason: string) => Promise<McpConnectOutcome>
}

/** Input of an `mcp_oauth_authorize` request. */
interface AuthorizeInput {
  server: string
  url: string
  authorize_url: string
}

interface PrepareHttpOAuthParams {
  serverCfg: McpServerConfig
  url: string
  registration: McpServerRegistration | undefined
  workspace: AdfWorkspace
  /** The agent's own store (agentSignInStore). */
  agentStore: McpOAuthStore
  executor: AgentExecutor | null
  signIns: Set<AbortController>
  signal: AbortSignal
  /** Raised outside a turn: each approval restores the executor state. */
  restoreState: boolean
}

/** The agent's MCP wiring, as registerMcpTools returns it. */
interface McpRuntime {
  manager: McpClientManager | null
  /** Folders to remove when the agent stops. */
  scratchDirs: () => string[]
  connect: (serverName: string, reason: string, opts: McpConnectOpts) => Promise<McpConnectOutcome>
  reconcile: () => Promise<void>
  /** Record that the stored tools of a server are those of its entry as it connected. */
  noteToolsRead: (serverName: string) => void
  initialConnections: ReadonlyMap<string, AbortController>
  cancelPending: () => void
  /** Raise the sign-ins deferred to this agent's next LLM turn (host beforeDispatch, not awaited). */
  runDeferredSignIns: () => Promise<void>
}

/**
 * Builds a fully wired headless agent runtime.
 *
 * The one path that builds an agent's runtime (RuntimeService).
 */
export class AgentRuntimeBuilder {
  // Once discovery can outlive a build, the file scan's worker count no
  // longer bounds process launches. Keep remote waits off the spawn queue.
  private readonly localStarts = new StartupQueue(6)
  private readonly remoteStarts = new StartupQueue(12)
  private readonly settings?: RuntimeSettingsStore
  readonly networks: AgentNetworks
  private readonly codeSandboxService: CodeSandboxService | null
  private readonly sandboxPackagesService: SandboxPackagesService | null
  private readonly podmanService: PodmanService | null
  private readonly wsConnectionManager: WsConnectionManager | null
  private readonly mcpPackageResolver: PackageResolver
  private readonly adapterPackageResolver: PackageResolver
  private readonly uvxPackageResolver: UvxPackageResolver | null
  private readonly uvManager: UvManager | null
  private readonly basePrompt: string
  private readonly toolPrompts: Record<string, string>
  private readonly compactionPrompt?: string
  private readonly mcpAuthPreflight: McpAuthPreflightRunner
  private readonly credentialEnvelopeLockedHint?: string
  private readonly mcpOAuthAppStore: McpAppOAuthStore | null
  private readonly mcpHttpOAuthFlow: typeof runMcpHttpOAuthFlow
  /** Keyed by the assembled handle the builder returned. */
  private readonly builtAgents = new WeakMap<object, BuiltAgentState>()
  /** The same states keyed by workspace, for calls that only carry the workspace. */
  private readonly builtByWorkspace = new WeakMap<AdfWorkspace, BuiltAgentState>()

  constructor(opts: AgentRuntimeBuilderOptions) {
    this.settings = opts.settings
    this.networks = opts.networks
    this.codeSandboxService = opts.codeSandboxService ?? null
    this.sandboxPackagesService = opts.sandboxPackagesService ?? null
    this.podmanService = opts.podmanService ?? null
    this.wsConnectionManager = opts.wsConnectionManager ?? null
    this.mcpPackageResolver = opts.mcpPackageResolver ?? new PackageResolver('mcp-servers')
    this.adapterPackageResolver = opts.adapterPackageResolver ?? new PackageResolver('channel-adapters')
    this.uvxPackageResolver = opts.uvxPackageResolver ?? null
    this.uvManager = opts.uvManager ?? null
    this.basePrompt = opts.basePrompt ?? ''
    this.toolPrompts = opts.toolPrompts ?? {}
    this.compactionPrompt = opts.compactionPrompt
    this.mcpAuthPreflight = opts.mcpAuthPreflight ?? createHeadlessMcpAuthPreflight()
    this.credentialEnvelopeLockedHint = opts.credentialEnvelopeLockedHint
    this.mcpOAuthAppStore = opts.mcpOAuthAppStore ?? null
    this.mcpHttpOAuthFlow = opts.mcpHttpOAuthFlow ?? runMcpHttpOAuthFlow
  }

  async build(opts: BuildAgentRuntimeOptions): Promise<AssembledAgent<'daemon'>> {
    const { workspace, filePath, config, provider } = opts
    this.networks.bind(config.id, workspace.readFile(NETWORK_FILE))
    const agentId = filePath ?? config.id
    const label = filePath ?? config.id
    // Every credential read below goes through this cell: an unlock after
    // start (applyDerivedKey) reaches MCP, adapters and AdfCallHandler alike.
    const keyRef: DerivedKeyRef = { current: opts.derivedKey ?? null }
    if (keyRef.current) emitAgentDerivedKeyChanged(workspace, keyRef.current)

    // Inbox and stream-binding declarations, in the running config and the file.
    ensureCoreToolDeclarations(config, workspace, filePath ?? config.id)
    // Backward compat, running config only: container_exec →
    // compute_exec. AdfDatabase migrates the stored declaration on open.
    const legacyComputeDecl = config.tools.find(t => t.name === 'container_exec')
    if (legacyComputeDecl) legacyComputeDecl.name = 'compute_exec'

    const registry = new ToolRegistry()
    registerBuiltInTools(registry, this.networks)

    const adfCallHandler = this.createAdfCallHandler({
      workspace,
      config,
      provider,
      registry,
      createProvider: opts.createProvider,
      keyRef,
    })

    this.registerCodeTools(registry, workspace, config, agentId, adfCallHandler)
    this.registerComputeTools(registry, workspace, config, filePath)
    // A discovery can complete on either side of assembly. Once assembled,
    // send the updated declarations to every live loop.
    let assembled: AssembledAgent<'daemon'> | undefined
    // Always install managers and their lifecycle hooks before publishing the
    // runtime. On boot only, let network I/O overlap the rest of the fleet.
    const pending: Promise<unknown>[] | undefined = opts.autostart ? [] : undefined
    const [mcpStartup, adapterStartup] = await Promise.allSettled([
      this.registerMcpTools(registry, workspace, config, label, !!filePath, adfCallHandler, () => assembled ?? null, keyRef, pending),
      this.registerChannelAdapters(workspace, config, keyRef, pending),
    ])

    let disposed = false
    let streamBindingManager: StreamBindingManager | null = null
    const cleanup = async () => {
      if (disposed) return
      disposed = true
      const cleanupPromises: Promise<unknown>[] = []
      const mcpRuntime = mcpStartup.status === 'fulfilled' ? mcpStartup.value : null
      const adapterRuntime = adapterStartup.status === 'fulfilled' ? adapterStartup.value : null
      // Stop preprocessing, handshakes and interactive OAuth before removing
      // the manager's entries and closing its connected servers.
      mcpRuntime?.cancelPending()
      if (mcpRuntime?.manager) {
        const mgr = mcpRuntime.manager
        mgr.removeAllListeners()
        cleanupPromises.push(mgr.disconnectAll())
      }
      if (adapterRuntime?.manager) {
        const mgr = adapterRuntime.manager
        mgr.removeAllListeners()
        cleanupPromises.push(mgr.stopAll())
      }
      streamBindingManager?.stopAll('agent_stopped')
      if (this.podmanService) {
        // Drop this agent from the compute environment's active set so the
        // daemon never leaks activeAgentIds across load/unload cycles.
        try { this.podmanService.unregisterAgent(config.id) } catch { /* best effort */ }
        cleanupPromises.push(this.podmanService.releaseIsolated(config.name, config.id))
      }
      await Promise.allSettled(cleanupPromises)
      for (const dir of mcpRuntime?.scratchDirs() ?? []) removeScratchDir(dir)
      if (this.codeSandboxService) {
        // Reap by prefix: lambdas, middleware and taps live in derived sandbox
        // ids (`<agentId>:lambda:<file>:<fn>[:<invocation>]`), and cold lambdas
        // mint a fresh one per invocation — destroying only `agentId` leaks them.
        try { this.codeSandboxService.destroyForAgent(agentId) } catch { /* best effort */ }
        try { this.codeSandboxService.destroyForAgent(configIdOwner(config.id)) } catch { /* best effort */ }
      }
    }

    try {
      if (mcpStartup.status === 'rejected') throw mcpStartup.reason
      if (adapterStartup.status === 'rejected') throw adapterStartup.reason
      const mcpRuntime = mcpStartup.value
      const adapterRuntime = adapterStartup.value
      if (pending?.length) {
        registry.initialDiscovery = Promise.allSettled(pending).then(() => { registry.initialDiscovery = undefined })
      }

      // StreamBindingManager is keyed by the stable agent id (config.id), the
      // id the podman compute registry tracks.
      streamBindingManager = this.registerStreamBindingTools(registry, workspace, config, config.id, filePath ?? config.id, !!filePath)
      this.wireFetchMiddleware(registry, workspace, agentId, adfCallHandler)
      const sysGetConfigTool = registry.get('sys_get_config') as SysGetConfigTool | undefined
      sysGetConfigTool?.setToolDiscoveryProvider((ws) => buildToolDiscovery(ws.getAgentConfig(), registry))

      const systemScopeHandler = this.codeSandboxService && adfCallHandler
        ? new SystemScopeHandler(workspace, this.codeSandboxService, adfCallHandler, agentId)
        : null

      // Umbilical bus + taps + agent.loaded/unloaded + adapter/MCP bridges
      // (runtime/umbilical-lifecycle.ts). Listed FIRST so its start runs before
      // every other resource and its stop runs last.
      const umbilical = createUmbilicalResources({
        agentId: config.id,
        workspace,
        filePath,
        config,
        codeSandboxService: this.codeSandboxService,
        adfCallHandler,
        adapterManager: adapterRuntime.manager,
        mcpManager: mcpRuntime.manager,
      })

      assembled = assembleAgent({
        profile: 'daemon',
        workspace,
        config,
        provider,
        registry,
        networks: this.networks,
        ...(this.settings ? { effectiveRuntime: { settings: this.settings } } : {}),
        restoreLoop: opts.restoreLoop,
        basePrompt: opts.prompts ? opts.prompts.basePrompt : this.basePrompt,
        basePromptSource: opts.prompts?.basePromptSource,
        toolPrompts: opts.prompts ? opts.prompts.toolPrompts : this.toolPrompts,
        compactionPrompt: opts.prompts ? opts.prompts.compactionPrompt : this.compactionPrompt,
        adfCallHandler,
        createProvider: opts.createProvider,
        systemScopeHandler,
        adapterManager: adapterRuntime.manager,
        codeSandboxService: this.codeSandboxService,
        mcpManager: mcpRuntime.manager,
        // The umbilical lifecycle creates the TapManager in its start(), so the
        // handle reads it late.
        getTapManager: () => umbilical.lifecycle.getTapManager(),
        resources: [
          ...umbilical.resources,
          { name: 'daemon-runtime-resources', stop: cleanup },
          { name: 'stream_bind', applyConfig: (next) => streamBindingManager?.applyConfig(next.stream_bind, next.stream_bindings ?? []) },
        ],
        host: {
          // A sign-in deferred from a config write while no turn ran is
          // raised with the agent's next LLM turn (agent scope only: timers
          // and lambdas never raise it). Not awaited: the turn proceeds and
          // the server stays needs_sign_in until the request resolves.
          beforeDispatch: (dispatch) => {
            if (dispatch.scope === 'agent') void mcpRuntime.runDeferredSignIns()
          },
          onTriggerError: (error, dispatch) => {
            const eventType = 'event' in dispatch ? dispatch.event.type : dispatch.events[0]?.type ?? 'batch'
            try {
              workspace.insertLog(
                'error',
                'runtime',
                'trigger_error',
                eventType,
                String(error instanceof Error ? error.message : error).slice(0, 200),
              )
            } catch { /* non-fatal */ }
          },
          // Fires for every config change routed through applyConfigChange:
          // the agent's own sys_update_config / loop_manage and the daemon's
          // config writes (RuntimeService.setAgentConfig): mesh copy, MCP
          // reconcile, adapter reconcile (file rename is RuntimeService's).
          onConfigChanged: async (updatedConfig) => {
            emitAgentConfigChanged(workspace, updatedConfig)
            // Fire-and-forget like Studio: a container spawn must never block
            // the tool return or the config save; failures are logged inside.
            void applyConfigSection(workspace, 'mcp.servers', () => mcpRuntime.reconcile())
            const adapterManager = adapterRuntime.manager
            if (!adapterManager) return
            await applyConfigSection(workspace, 'adapters', () => adapterManager.reconcile({
              registrations: this.getAdapterRegistrations(),
              adaptersConfig: updatedConfig.adapters,
              workspace,
              derivedKey: keyRef.current,
              // Same locked-credentials gate as the initial start: an adapter
              // (re-)enabled while its sealed credentials are locked gets the
              // stub, which restartLockedAdapters replaces after unlock. The
              // real factory would fail on a null credential and never be
              // retried once the identity becomes ready.
              resolveFactory: (type, reg) => this.resolveAdapterFactoryUnlessLocked(type, reg, workspace, keyRef.current),
            }))
          },
          onAutostartChild: async () => false,
        },
      })
      // Late MCP connects (background retry after a failed initial connect, or
      // auto-restart after a drop) must register their tools exactly like
      // initial success.
      // syncDiscoveredMcpTools is idempotent, so re-discovery of an
      // already-registered server does not duplicate.
      //
      // CRITICAL: read the config FRESH at event time via resyncServerTools. The
      // captured `config` is a start-time snapshot; every post-start change
      // (sys_update_config, UI enable/visible toggles, "Always approve") lands in
      // the workspace on a NEW object (getAgentConfig JSON.parses a fresh copy),
      // never in this closure. Syncing+persisting the stale snapshot on a reconnect
      // reverted those changes — e.g. a tool absorbed into the shell
      // (enabled:true, visible:false) flipped back, or an enabled tool clobbered to
      // disabled, so the UI showed it enabled while the executor/shell gate read
      // the clobbered declaration and rejected the call as "not enabled".
      if (mcpRuntime.manager) {
        const lateMcpManager = mcpRuntime.manager
        lateMcpManager.on('tools-discovered', (serverName, tools) => {
          // The initial connect owns its discovery and env-schema update.
          if (mcpRuntime.initialConnections.has(serverName)) return
          // The whole body is guarded: a throw here would propagate through
          // emit into the MCP retry promise and surface as an
          // unhandledRejection in the daemon.
          try {
            resyncServerTools({
              getFreshConfig: () => workspace.getAgentConfig(),
              serverName,
              tools,
              registry,
              manager: lateMcpManager,
              persist: (fresh) => { try { workspace.setAgentConfig(fresh) } catch { /* best effort */ } },
              fanOut: (fresh) => {
                // A6: route through the assembled choke point so loopPool.reconcile
                // runs and rawConfig stays fresh — a hand-rolled executor/trigger/
                // callHandler updateConfig left side loops on stale derived config.
                // notifyHost:false — this is a reconnect resync, not an edit.
                if (assembled) assembled.applyConfigChange(fresh, { notifyHost: false })
                else adfCallHandler?.updateConfig(fresh)
              },
            })
            mcpRuntime.noteToolsRead(serverName)
            console.log(`[AgentRuntimeBuilder][MCP] Registered ${tools.length} tools for "${serverName}" after late connect`)
          } catch (err) {
            console.error(`[AgentRuntimeBuilder][MCP] Late tools-discovered handling failed for "${serverName}":`, err)
          }
        })
      }
      await assembled.start()
      const state: BuiltAgentState = {
        workspace,
        label,
        keyRef,
        mcpManager: mcpRuntime.manager,
        adapterManager: adapterRuntime.manager,
        connectMcpServer: (serverName, reason) => mcpRuntime.connect(serverName, reason, { interactive: false }),
      }
      this.builtAgents.set(assembled, state)
      this.builtByWorkspace.set(workspace, state)
      return assembled
    } catch (error) {
      await cleanup()
      try { workspace.dispose() } catch { /* idempotent */ }
      throw error
    }
  }

  private createAdfCallHandler(opts: {
    workspace: AdfWorkspace
    config: AgentConfig
    provider: LLMProvider
    registry: ToolRegistry
    createProvider?: (config: AgentConfig) => LLMProvider
    keyRef: DerivedKeyRef
  }): AdfCallHandler | null {
    if (!this.codeSandboxService) return null

    const { config } = opts
    // Keep the RPC bridge available for live configuration. In particular,
    // `sys_update_config` can add pre_llm_hook to an agent that originally had
    // no code-related declaration; the next turn must execute it, not fail due
    // to a construction-time omission. The bridge itself grants no tool.

    return new AdfCallHandler({
      toolRegistry: opts.registry,
      workspace: opts.workspace,
      config,
      provider: opts.provider,
      createProvider: opts.createProvider,
      // ONLY reads from adf_identity — code_access + spec-D13 key-material guard.
      resolveIdentity: (purpose: string) => opts.workspace.getIdentityForCode(purpose, opts.keyRef.current),
      getSigningKey: () => opts.workspace.getSigningKeys(opts.keyRef.current)?.privateKey ?? null,
      networks: this.networks,
    })
  }

  private registerCodeTools(
    registry: ToolRegistry,
    workspace: AdfWorkspace,
    config: AgentConfig,
    agentId: string,
    adfCallHandler: AdfCallHandler | null,
  ): void {
    const sandbox = this.codeSandboxService
    if (!sandbox) return
    const timeoutLimit = liveExecutionTimeout(workspace)
    // Registered while declared, including declarations added later on the
    // running agent (ToolRegistry.provideDeclared).
    registry.provideDeclared('sys_code', () => new SysCodeTool(
      sandbox,
      agentId,
      adfCallHandler ?? undefined,
      timeoutLimit,
    ), config.tools)
    // Normal sys_lambda access remains declaration-dependent. A hook that is
    // added live uses its private registry/backend instead of this shared path.
    if (adfCallHandler) {
      registry.provideDeclared('sys_lambda', () => new SysLambdaTool(
        sandbox,
        adfCallHandler,
        agentId,
        timeoutLimit,
      ), config.tools)
    }
    const packages = this.sandboxPackagesService
    if (packages) {
      registry.provideDeclared('npm_install', () => new NpmInstallTool(packages, this.networks), config.tools)
      registry.provideDeclared('npm_uninstall', () => new NpmUninstallTool(), config.tools)
    }
  }

  private registerComputeTools(registry: ToolRegistry, workspace: AdfWorkspace, config: AgentConfig, filePath: string | null): void {
    const inputs = (): ComputeCapabilityInputs => ({
      podmanService: this.podmanService,
      computeSettings: this.settings?.get('compute'),
      runtimeHostAllowed: this.getComputeRoutingSettings(this.networks.get(config.id)).hostAccessEnabled,
      describeHost: describeHostEnv,
      network: this.networks.get(config.id),
    })
    const caps = buildComputeCapabilities(config, inputs())
    // Live: a compute change the agent makes mid-run applies on its next call.
    const liveCaps = liveComputeCapabilities(caps, () => workspace.getAgentConfig(), inputs, filePath ?? undefined)

    const configTool = registry.get('sys_update_config') as SysUpdateConfigTool | undefined
    if (configTool) configTool.registeredEndpoints = () => executionTargetsFromSettings(this.settings?.get('compute'))
    registry.register(new FsTransferTool(this.podmanService, liveCaps))
    registry.register(new ComputeExecTool(this.podmanService, liveCaps, liveExecutionTimeout(workspace)))
  }

  private registerStreamBindingTools(
    registry: ToolRegistry,
    workspace: AdfWorkspace,
    config: AgentConfig,
    agentId: string,
    agentFilePath: string,
    hasFile: boolean,
  ): StreamBindingManager {
    const hostGate = this.settings && hasFile ? HostBindingGrants.for(this.settings).gate({ agentId, filePath: agentFilePath }) : null
    const manager = new StreamBindingManager(agentId, config.name, agentFilePath, config.stream_bind, this.wsConnectionManager, this.podmanService, workspace, hostGate, this.networks)
    registry.register(new StreamBindTool(manager))
    registry.register(new StreamUnbindTool(manager))
    registry.register(new StreamBindingsTool(manager))
    manager.loadDeclarations(config.stream_bindings ?? [])
    return manager
  }

  private async registerMcpTools(
    registry: ToolRegistry,
    workspace: AdfWorkspace,
    config: AgentConfig,
    filePathOrId: string,
    hasFile: boolean,
    adfCallHandler: AdfCallHandler | null,
    getAssembled: () => AssembledAgent<'daemon'> | null,
    keyRef: DerivedKeyRef,
    background?: Promise<unknown>[],
  ): Promise<McpRuntime> {
    // Create the manager unconditionally: mcp_install must be able to connect a
    // server even when the agent started with zero configured servers.
    const scratchDir = createScratchDir(filePathOrId)
    // OAuth (http) connect: attach + silently refresh the agent-sealed token.
    // The connect itself never opens a browser: an absent token surfaces the
    // terminal "Authorization required" status, a locked envelope surfaces the
    // keystore's actionable hint (both propagate as the server's error). The
    // interactive sign-in runs BEFORE the connect, from an agent call only
    // (prepareHttpOAuth). Reads use the agent's current derived key.
    const agentSignIns = (serverName: string): McpOAuthStore => this.agentSignInStore(workspace, serverName, keyRef, () => {
      const use = accessUse(serverName)
      return !!use && !accessProblem(use, access, accessAgent)
    })
    const oauthProviderFactory = buildOAuthProviderFactory(cfg => agentSignIns(cfg.name),
      undefined,
      ownerClientResolver(() => this.getMcpRegistrations()),
    )
    const manager = new McpClientManager(scratchDir, oauthProviderFactory)
    const initialConnections = new Map<string, AbortController>()
    const cancelInitial = (name: string) => {
      initialConnections.get(name)?.abort()
      initialConnections.delete(name)
    }
    const lifecycle = new AbortController()
    const { signal } = lifecycle
    // Connects in progress by server, also before the manager holds it (uv,
    // sign-in, container). An edit, removal or uninstall ends them.
    const connecting = new Map<string, Set<AbortController>>()
    const cancelConnects = (name: string) => {
      cancelInitial(name)
      for (const attempt of connecting.get(name) ?? []) attempt.abort()
    }
    const stopped: McpConnectOutcome = { toolsDiscovered: 0, error: 'Agent stopped before MCP connection completed' }
    // Interactive sign-ins in flight, aborted at teardown; one per server.
    const signIns = new Set<AbortController>()
    const signInsByServer = new Map<string, Promise<OAuthReadiness>>()
    // Servers whose sign-in waits for the next turn (deferSignIn).
    const deferredSignIns = new Set<string>()
    let deferredRun: Promise<void> | null = null

    manager.on('log', (serverName, entry) => {
      const level = entry.stream === 'stderr' ? 'warn' : 'info'
      try { workspace.insertLog(level, 'mcp', entry.stream, serverName, entry.message) } catch { /* ignore */ }
    })
    manager.on('status-changed', (serverName, status, error) => {
      if (status === 'error') {
        try { workspace.insertLog('error', 'mcp', 'status', serverName, error ?? 'MCP server entered error state') } catch { /* ignore */ }
      }
    })

    const credentials = {
      getDecrypted: (p: string) => workspace.getIdentityDecrypted(p, keyRef.current),
      hasRow: (p: string) => workspace.getIdentityRow(p) !== null,
      setIdentitySealed: (p: string, v: string) => workspace.setIdentitySealed(p, v),
      envelopeLockedHint: this.credentialEnvelopeLockedHint,
    }

    // The owner's approval per agent and Settings server (mcp-access-grants.ts).
    // `accessAgent` keeps its identity: a move of the file updates its path.
    const access = this.settings && hasFile ? McpAccessGrants.for(this.settings) : null
    const accessAgent = { agentId: config.id, filePath: filePathOrId }
    const identity: AgentIdentity = {
      has: purpose => workspace.getIdentityRow(purpose) !== null,
      read: purpose => workspace.getIdentityDecrypted(purpose, keyRef.current),
    }
    /** How the agent uses a server of the settings now. */
    const accessUse = (serverName: string) => agentServerUses(workspace.getAgentConfig(), {
      registrations: this.getMcpRegistrations(), compute: this.settings?.get('compute'), network: this.networks.get(config.id), hasPodman: !!this.podmanService,
    }, identity).find(u => u.server === serverName)

    const installs = { npmResolver: this.mcpPackageResolver, uvxResolver: this.uvxPackageResolver ?? undefined }
    const { resolveServer, agentEnvironment, hostStartProblem, prepareServer, startAgain, serverDirs, startedWith } = createMcpServerStart({
      workspace, filePath: filePathOrId, manager, scratchDir, settings: this.settings,
      network: { rule: () => this.networks.get(config.id), refusal: () => this.networks.refusal(config.id, 'remoteMcp') },
      podman: this.podmanService, uvManager: this.uvManager, installs, credentials, identity,
      accessProblem: use => accessProblem(use, access, accessAgent),
      signIn: (serverCfg, url, registration, opts, signal) => this.prepareHttpOAuth({
        serverCfg, url, registration, workspace, agentStore: agentSignIns(serverCfg.name), signIns, signal,
        executor: opts.interactive ? getAssembled()?.executor ?? null : null,
        inFlight: signInsByServer,
        restoreState: opts.outsideTurn === true,
      }),
    })

    // Connect ONE already-configured server, sync its discovered tools, persist,
    // and fan the fresh config out to the live executor. Shared by the initial
    // connect loop, the mcp_install / mcp_restart closures, the owner restart
    // and the config reconcile. `freshConfig` is the caller's responsibility —
    // the closures pass workspace.getAgentConfig() so post-start config changes
    // are never clobbered by a start-time snapshot. `interactive` is true only
    // for calls an agent loop drives (Studio gates its interactive OAuth on the
    // same thing: a live executor during a hot install/restart/reconcile).
    // A copy of each server's entry as it was last connected or tried, on
    // every attempt (also a failed one, so a broken entry is not retried at
    // each save). A copy: syncDiscoveredMcpTools changes the entry in place.
    const lastAttempted = new Map<string, McpServerConfig>()
    // For the next load: which entry the tools just stored were read with.
    const toolsReadWith = (): Record<string, string> => {
      try { return (JSON.parse(workspace.getMeta(MCP_TOOLS_READ_WITH_META_KEY) ?? '{}') ?? {}) as Record<string, string> } catch { return {} }
    }
    const noteToolsRead = (serverName: string): void => {
      const hash = startedWith.get(serverName)
      const noted = toolsReadWith()
      if (!hash || noted[serverName] === hash) return
      const configured = new Set((workspace.getAgentConfig().mcp?.servers ?? []).filter(s => s.transport !== 'http').map(s => s.name))
      const next = Object.fromEntries(Object.entries({ ...noted, [serverName]: hash }).filter(([name]) => configured.has(name)))
      try { workspace.setMeta(MCP_TOOLS_READ_WITH_META_KEY, JSON.stringify(next), 'readonly') } catch { /* it starts at the next load */ }
    }
    const connectOneServer = async (
      freshConfig: AgentConfig,
      serverName: string,
      reason: string,
      connectOpts: McpConnectOpts,
      initial?: AbortController,
    ): Promise<McpConnectOutcome> => {
      const attempt = new AbortController()
      const running = connecting.get(serverName) ?? new Set<AbortController>()
      connecting.set(serverName, running.add(attempt))
      const replaced = (): McpConnectOutcome | null => attempt.signal.aborted && !lifecycle.signal.aborted
        ? { toolsDiscovered: 0, error: `"${serverName}" was edited or removed before it connected` }
        : null
      try {
        // Tracked from here: a call made while the server is prepared waits for it.
        const outcome = await manager.trackStart(serverName, attemptConnect(freshConfig, serverName, reason, connectOpts, attempt, initial))
        return replaced() ?? outcome
      } catch (err) {
        const outcome = replaced()
        if (outcome) return outcome
        throw err
      } finally {
        running.delete(attempt)
        if (!running.size && connecting.get(serverName) === running) connecting.delete(serverName)
      }
    }
    const attemptConnect = async (
      freshConfig: AgentConfig,
      serverName: string,
      reason: string,
      connectOpts: McpConnectOpts,
      attempt: AbortController,
      initial?: AbortController,
    ): Promise<McpConnectOutcome> => {
      // A restart or unlock supersedes queued work and preflight too, before
      // there is a transport in the manager for disconnect() to cancel.
      if (!initial) cancelInitial(serverName)
      // A sign-in is for the server and URL, not for one version of the entry:
      // an edit does not end it, and the connect that follows joins it.
      const signInSignal = initial ? AbortSignal.any([initial.signal, lifecycle.signal]) : lifecycle.signal
      const signal = AbortSignal.any([signInSignal, attempt.signal])
      if (signal.aborted) return stopped
      if (connectOpts.endFirst) {
        await manager.endForRestart(serverName)
        if (signal.aborted) return stopped
        freshConfig = workspace.getAgentConfig()
      }
      const entry = freshConfig.mcp?.servers?.find(s => s.name === serverName)
      if (entry) lastAttempted.set(serverName, structuredClone(entry))
      const prepared = await prepareServer(freshConfig, serverName, connectOpts, signal, signInSignal).catch(async (err: unknown) => {
        // Its status says why it did not start.
        if (!signal.aborted && err instanceof McpAccessError) await manager.disconnect(serverName)
        if (!signal.aborted) await (entry ? manager.markFailed(entry, err) : manager.disconnect(serverName))
        throw err
      })
      if (!prepared) return stopped
      const { location, hostDenied, oauthReadiness, appEnvKeys, agentEnvKeys } = prepared
      console.log(`[AgentRuntimeBuilder][MCP] ${reason}: connecting "${serverName}" (${location})`)
      const tools = await manager.connect(prepared.config, prepared.options)
      if (signal.aborted) return stopped
      if (!tools) {
        if (connectOpts.deferSignIn && oauthReadiness === 'no_token') {
          // No turn to raise the sign-in in (a config write to an idle or off
          // agent): it is raised before the agent's next turn. Visible as the
          // server status and in adf_logs until then.
          deferredSignIns.add(serverName)
          const message = `Sign-in required for "${serverName}": the OAuth sign-in is requested with this agent's next turn, or when the agent calls mcp_restart("${serverName}").`
          manager.markNeedsSignIn(prepared.config, message)
          console.warn(`[AgentRuntimeBuilder][MCP] ${message}`)
          try { workspace.insertLog('warn', 'mcp', 'oauth_signin_pending', serverName, message) } catch { /* non-fatal */ }
        }
        const state = manager.getServerState(serverName)
        const stderrTail = state?.logs.filter(l => l.stream === 'stderr').slice(-5).map(l => l.message)
        return { toolsDiscovered: 0, location, hostDenied, error: state?.error || `Another start of "${serverName}" replaced this one.`, stderrTail: stderrTail?.length ? stderrTail : undefined }
      }
      deferredSignIns.delete(serverName)

      // Read once, after the handshake: a toggle or removal while it was
      // pending must win. Never publish tools for a detached server.
      const applied = workspace.getAgentConfig()
      const current = applied.mcp?.servers?.find(s => s.name === serverName)
      if (!current) {
        await manager.disconnect(serverName)
        return stopped
      }
      const changed = syncDiscoveredMcpTools(applied, current, tools, registry, manager)
      const nextSchema = captureEnvSchema(current, appEnvKeys, agentEnvKeys)
      if (nextSchema) current.env_schema = nextSchema
      if (changed || nextSchema) workspace.setAgentConfig(applied)
      noteToolsRead(serverName)
      const assembled = getAssembled()
      if (assembled) {
        // Refresh side-loop registries even when the schemas didn't change.
        assembled.applyConfigChange(applied, { notifyHost: false })
      } else {
        // Assembly consumes the original object, including discoveries that
        // finished before the channel adapters.
        config.tools = applied.tools
        config.mcp = applied.mcp
        adfCallHandler?.updateConfig(applied)
      }
      return { toolsDiscovered: tools.length, location, hostDenied }
    }

    // --- Live MCP reconcile ----------------------------------------------------
    // Without restarting the agent. First, at each save: end every server that
    // left the config or whose entry changed. This does not wait for another
    // server's slow connect, nor depend on whether the new entry can start.
    // Then, one at a time: connect each server with no record.
    const closing = new Map<string, Promise<void>>()
    const endChanged = (config: AgentConfig): McpServerConfig[] => {
      const { connect, remove } = planMcpReconcile(config, lastAttempted, this.getMcpRegistrations())
      const edited = connect.map(s => s.name).filter(name => lastAttempted.has(name))
      for (const name of [...remove, ...edited]) {
        cancelConnects(name)
        // The connect below goes by the record, also when a later save restores the old entry.
        lastAttempted.delete(name)
        deferredSignIns.delete(name)
        // A removed server's tools stop reaching the model. An edited one keeps
        // them: a call meanwhile says why the server is not connected.
        if (remove.includes(name)) {
          for (const tool of registry.getAll()) {
            if (tool instanceof McpTool && tool.getServerName() === name) registry.unregister(tool.name)
          }
        }
        const closed = Promise.all([closing.get(name), manager.disconnect(name)]).then(
          () => { console.log(`[AgentRuntimeBuilder][MCP] Reconcile: disconnected "${name}" (${remove.includes(name) ? 'removed from' : 'edited in'} config)`) },
          (err) => { console.warn(`[AgentRuntimeBuilder][MCP] Reconcile: disconnect failed for "${name}":`, err instanceof Error ? err.message : err) },
        ).finally(() => { if (closing.get(name) === closed) closing.delete(name) })
        closing.set(name, closed)
      }
      return connect
    }
    const connectChanged = async (): Promise<void> => {
      while (!signal.aborted) {
        // The config now, before each connect: a server edited or removed during the previous one is up to date.
        const nextConfig = workspace.getAgentConfig()
        const [serverCfg] = endChanged(nextConfig)
        if (!serverCfg) return
        const name = serverCfg.name
        const old = closing.get(name)
        if (old) {
          await old
          continue
        }
        try {
          // Interactive only while a turn runs (the agent's own
          // sys_update_config). A daemon config write to an idle or off agent
          // must not leave it in awaiting_approval with no turn to resume.
          const interactive = getAssembled()?.executor.isTurnActive() ?? false
          const result = await connectOneServer(nextConfig, name, 'Attached', { interactive, deferSignIn: !interactive, onlySetUp: true })
          if (signal.aborted) return
          if (result.toolsDiscovered > 0) {
            console.log(`[AgentRuntimeBuilder][MCP] Reconcile: connected "${name}" — ${result.toolsDiscovered} tools now available to agent`)
          } else if (result.error) {
            // The manager already holds this failure (status error + reason).
            console.error(`[AgentRuntimeBuilder][MCP] Reconcile: "${name}" failed to connect — no tools available to agent: ${result.error}`)
          } else {
            console.warn(`[AgentRuntimeBuilder][MCP] Reconcile: "${name}" connected with no tools (may need credentials or a later reconnect)`)
          }
        } catch (err) {
          if (signal.aborted) return
          // One server's failure must not abort the others or the config save.
          console.error(`[AgentRuntimeBuilder][MCP] Reconcile: connect failed for "${name}":`, err instanceof Error ? err.message : err)
        }
      }
    }
    const reconcileQueue = serialQueue()
    const reconcile = async (): Promise<void> => {
      if (signal.aborted) return
      endChanged(workspace.getAgentConfig())
      await Promise.all([...closing.values(), reconcileQueue.run(connectChanged)])
    }

    const connectCurrent = (serverName: string, reason: string, opts: McpConnectOpts): Promise<McpConnectOutcome> =>
      signal.aborted ? Promise.resolve(stopped) : connectOneServer(workspace.getAgentConfig(), serverName, reason, opts)
    // After a revoke, the copy of the owner's sign-in goes from the agent. One
    // the agent made itself, before the server was in the settings, stays.
    const dropSignInCopy = async (serverName: string): Promise<void> => {
      const agentStore = new AgentKeystoreOAuthStore(workspace, serverName, keyRef.current)
      const copy = agentStore.stored()
      if (!copy || !await this.isOwnersSignIn(serverName, copy) || signal.aborted) return
      // Allowed again meanwhile: the connect uses it.
      const use = accessUse(serverName)
      if (use && access?.state(accessAgent, use) === 'revoked') await agentStore.invalidate('')
    }
    // The owner allowed or revoked a server for this agent: it starts or ends now.
    const detachAccess = access?.attach(accessAgent, {
      changed: (serverName, allowed) => {
        if (signal.aborted || !workspace.getAgentConfig().mcp?.servers?.some(s => s.name === serverName)) return
        cancelConnects(serverName)
        // Revoked: the restart finds that out, ends the server and says why.
        restart(serverName, allowed ? 'Allowed by the owner' : 'Revoked by the owner', { interactive: false }).catch((err: unknown) => {
          console.error(`[AgentRuntimeBuilder][MCP] "${serverName}" after the owner's change:`, err instanceof Error ? err.message : err)
        }).then(() => (allowed ? undefined : dropSignInCopy(serverName))).catch((err: unknown) => {
          console.error(`[AgentRuntimeBuilder][MCP] The sign-in copy for "${serverName}" was not removed:`, err instanceof Error ? err.message : err)
        })
      },
    })
    const runtime: McpRuntime = {
      initialConnections,
      manager,
      scratchDirs: () => [scratchDir, ...serverDirs.values()],
      connect: connectCurrent,
      reconcile,
      noteToolsRead,
      cancelPending: () => {
        lifecycle.abort()
        detachAccess?.()
        for (const pending of initialConnections.values()) pending.abort()
        initialConnections.clear()
        for (const controller of signIns) controller.abort()
        signIns.clear()
        deferredSignIns.clear()
      },
      runDeferredSignIns: () => {
        if (signal.aborted) return Promise.resolve()
        // Single flight; nobody waits on it. Its approvals run beside the
        // turn (restoreState) and never touch the executor state mid-turn.
        if (deferredRun) return deferredRun
        if (deferredSignIns.size === 0) return Promise.resolve()
        if (!getAssembled()?.executor) return Promise.resolve()
        const names = [...deferredSignIns]
        deferredSignIns.clear()
        deferredRun = (async () => {
          for (const name of names) {
            if (signal.aborted) return
            const fresh = workspace.getAgentConfig()
            if (!fresh.mcp?.servers?.some(s => s.name === name)) continue
            try {
              await connectOneServer(fresh, name, 'Sign-in with next turn', { interactive: true, outsideTurn: true, onlySetUp: true })
            } catch (err) {
              console.error(`[AgentRuntimeBuilder][MCP] Deferred sign-in failed for "${name}":`, err instanceof Error ? err.message : err)
            }
          }
        })().finally(() => { deferredRun = null })
        return deferredRun
      },
    }

    // Ends what runs or starts, however far it is, and starts the server from
    // its setup of now. Calls that waited for the old start wait for this one.
    const restart = (serverName: string, reason: string, opts: McpConnectOpts): Promise<McpConnectOutcome> =>
      connectCurrent(serverName, reason, { ...opts, endFirst: true })

    // The owner's restart / connect-after-attach (POST /agents/:id/mcp/servers/:name/restart).
    // Not interactive: the owner's restart reuses the stored connection and never prompts.
    registerMcpConnector(manager, (serverName, reason = 'Owner restart') => restart(serverName, reason, { interactive: false }))

    // Register the MCP management tools UNCONDITIONALLY — declared/enabled
    // gating happens per-call in the shell/executor, not at registration time.
    // Gating registration on the start-time config leaves the registry stale
    // when a tool is enabled later (the bug this fixes for headless agents).
    registry.register(new McpInstallTool(this.networks, async (serverName, installOptions) => {
      if (signal.aborted) return stopped
      const freshConfig = workspace.getAgentConfig()
      const serverCfg = freshConfig.mcp?.servers?.find(s => s.name === serverName)
      if (!serverCfg) return
      const refusal = installOptions?.auth ? this.networks.refusal(config.id, 'mcpSignIn') : null
      if (refusal) throw new Error(refusal)
      // Interactive OAuth preflight before the real connect. The headless
      // default opens the auth URL best-effort, logs it, and waits for the
      // auth subcommand to exit — failing plainly with the URL on timeout.
      if (installOptions?.auth && serverCfg.transport !== 'http') {
        // SECURITY: pin the executable identity to the Settings registration
        // (if any) so a tampered .adf command/args can't run under auth.
        const resolved = resolveServer(serverName, freshConfig, false)
        const { registration: authReg, cfg: pinned, placement } = resolved
        const { willContainerize, isolated } = placement
        // A server of the settings signs in as it is set up there.
        const { authArgs, authPort } = authReg ?? installOptions
        // The approval covers the server's own arguments, not ones an agent adds.
        if (placement.byApproval && !authReg && authArgs?.length) {
          throw new Error(`"${serverName}" runs on the host by your principal's approval, which does not cover these sign-in arguments. Ask your principal to set them on the server in ADF Studio → Settings → MCP servers.`)
        }
        const { file: fileEnv, stored: resolvedEnv, problem: notAllowed, credentials: checkedCredentials } = agentEnvironment(resolved)
        if (notAllowed) throw new McpAccessError(notAllowed)
        const cfg = { ...pinned, env: { ...fileEnv, ...registrationAppEnv(authReg) } }
        const authCfg = { ...cfg }
        let uvBinPath: string | undefined
        if (!(willContainerize && this.podmanService) && (cfg.pypi_package || cfg.command === 'uvx')) {
          try { uvBinPath = await this.uvManager?.ensureUv() } catch { /* uv not available */ }
          if (signal.aborted) return stopped
        }
        // Mirror the connect path's routing: containerized servers run the
        // auth subcommand INSIDE their container so tokens persist where the
        // server will run. ensure* failures propagate — fail plainly.
        let container: import('../services/mcp-auth-preflight').ContainerAuthTarget | undefined
        if (this.podmanService && willContainerize) {
          const podman = this.podmanService
          const podmanBin = await prepareAgentMcpContainer(podman, cfg.name, isolated, freshConfig, filePathOrId).catch((err: unknown) => {
            if (signal.aborted) return undefined
            if (err instanceof ComputeUnavailableError) manager.markFailed(cfg, err)
            throw err
          })
          if (!podmanBin || signal.aborted) return stopped
          const cc = resolveContainerCommand(cfg)
          container = {
            podmanBin,
            containerName: isolated ? isolatedContainerName(freshConfig.name, freshConfig.id) : 'adf-mcp',
            command: cc.command,
            args: cc.args,
            // The server's own home when it has credential files (mcp-server-home.ts).
            home: mcpServerContainerHome(cfg, containerAgentHome(isolated, freshConfig.id)),
          }
          // The auth subcommand writes tokens into $HOME — make sure it exists.
          try { await this.podmanService.ensureWorkspace(container.containerName, container.home!) } catch { /* preflight itself will surface real failures */ }
          if (signal.aborted) return stopped
        }
        const podmanSvc = this.podmanService
        const { owner, files: credFiles, capture: credCapture } = mcpServerCredentials(cfg, authReg, freshConfig.id, checkedCredentials)
        if (!container && !willContainerize) {
          // With identity-resolved values, as at connect, so a stored value wins over the client-file default.
          const withResolved = { ...cfg, env: { ...cfg.env, ...resolvedEnv } }
          authCfg.env = { ...authCfg.env, ...mcpHostHomeEnv(withResolved, owner, { ...inheritableEnv(), ...withResolved.env }) }
        }
        // Host credential target ONLY when routing chose host — a
        // container-intended server without a podman service must not
        // materialize or capture credentials on the host.
        const credTarget: CredentialFileTarget | null = container && podmanSvc
          ? containerCredentialTarget(podmanSvc, container.containerName, container.home ?? '/root')
          : (!willContainerize ? { kind: 'host', home: mcpServerHostHome(cfg, owner) } : null)
        if (credTarget) await materializeCredentialFiles(credFiles, cfg, credTarget)
        if (signal.aborted) return stopped
        const problem = placement.location === 'host' ? hostStartProblem(resolved)() : null
        if (problem) throw new Error(problem)
        await this.mcpAuthPreflight(authCfg, { authArgs, resolvedEnv, uvBinPath, container, authPort })
        if (signal.aborted) return stopped
        // Auth succeeded: capture files the flow stored (tokens) into the store.
        // What the sign-in of an allowed server stores is allowed with it.
        const capture = credCapture && { setIdentitySealed: (purpose: string, value: string) => {
          const before = accessUse(serverName)
          const allowed = !!before?.needed && !before.unreadable.length && access?.state(accessAgent, before) === 'allowed'
          credCapture.setIdentitySealed(purpose, value)
          const after = allowed ? accessUse(serverName) : undefined
          if (after) access?.allow(accessAgent, after, { tell: false })
        } }
        if (credTarget && capture) await writeBackCredentialFiles(capture, cfg, credTarget, new Date().toISOString(), (m) => { console.log(m); try { workspace.insertLog('info', 'mcp', 'credential_writeback', cfg.name, m.slice(0, 500)) } catch { /* non-fatal */ } })
      }
      return connectOneServer(freshConfig, serverName, 'Hot-load', { interactive: true })
    }, () => this.getMcpRegistrations(), (serverName, start) => {
      // The owner made the server available to agents. What the agent adds still waits, and a revoke stands.
      if (!access) return
      const use = accessUse(serverName)
      if (use?.needed && !hasVariables(use) && access.state(accessAgent, use) === 'off') access.allow(accessAgent, use, { tell: start })
    }))
    registry.register(new McpRestartTool(async (serverName) => {
      return restart(serverName, 'Agent reconnect', { interactive: true })
    }))
    registry.register(new McpUninstallTool((serverName) => {
      cancelConnects(serverName)
      lastAttempted.delete(serverName)
      manager.disconnect(serverName).catch(() => {})
      // Added again, it asks to sign in. Keys the owner entered for it stay.
      workspace.deleteIdentity(oauthKeystorePurpose(serverName))
    }))

    if (!config.mcp?.servers?.length) return runtime

    try {
      const registrations = new Map(this.getMcpRegistrations().map(r => [r.name, r]))

      // The tools of the others are not registered, so nothing offers them. A
      // queued, failed or slow connection must not change the tools' settings.
      // Copies stored before they were marked are marked while the owner's sign-in is still there to compare.
      for (const { name, url } of config.mcp.servers) {
        const address = registrations.get(name)?.url ?? url
        if (address && identity.has(oauthKeystorePurpose(name))) agentSignIns(name).get(address).catch(() => { /* locked: at its next connect */ })
      }
      const eligible = config.mcp.servers.filter(server => isRoutableMcpServer(server, [...registrations.values()]))

      // In the config that this start uses, and saved onto a fresh read: the
      // start-time config must not overwrite a config write made during the
      // start (design §6.1 row 24).
      restrictToolsOfServersNotSetUp(config, [...registrations.values()])
      const fresh = workspace.getAgentConfig()
      if (restrictToolsOfServersNotSetUp(fresh, [...registrations.values()])) workspace.setAgentConfig(fresh)

      const start = (server: McpServerConfig, reason: string, queued: boolean): Promise<void> => {
        const pending = new AbortController()
        initialConnections.set(server.name, pending)
        const connect = async () => {
          if (pending.signal.aborted) return
          try {
            const current = getAssembled() ? workspace.getAgentConfig() : config
            // Don't hold a start slot during retry backoff.
            await connectOneServer(current, server.name, reason, { interactive: false, backgroundRetry: queued, onlySetUp: true }, pending)
          } catch (err) {
            if (pending.signal.aborted) return
            console.error(`[AgentRuntimeBuilder][MCP] connect failed for "${server.name}":`, err)
          } finally {
            if (initialConnections.get(server.name) === pending) initialConnections.delete(server.name)
          }
        }
        if (!queued) return connect()
        const registration = registrations.get(server.name)
        const queue = (registration ? registration.type : server.transport) === 'http' ? this.remoteStarts : this.localStarts
        return queue.run(connect, pending.signal)
      }
      // A local server on this computer whose tools are known costs a process
      // for nothing until one is called. ADF uses nothing of a server but its
      // tools (no resources, prompts or notifications), so nothing else misses
      // it. Remote servers cost no process, and those in a container start at load.
      const readWith = toolsReadWith()
      const holdUntilCalled = (server: McpServerConfig): boolean => {
        try {
          const resolved = resolveServer(server.name, config, true)
          const { registration, cfg, placement } = resolved
          if (readWith[server.name] !== mcpConnectionHash(server, registration, installs)) return false
          if (cfg.transport !== 'stdio' || placement.willContainerize) return false
          // Not allowed: its status says so now, not at the first call.
          if (agentEnvironment(resolved, true).problem) return false
          if (!storedMcpToolsAreCurrent(config, server)) return false
          registerMcpTools(server.name, server.available_tools!, registry, manager)
          // It has not run yet: the first call starts it where a load would now.
          const again = startAgain(server.name, undefined, true, signal)
          manager.holdUntilCalled(cfg, {
            signal,
            // First calls take their turn like the servers of a load.
            again: async (attempt) => {
              let tools: McpToolInfo[] | null = null
              await this.localStarts.run(async () => { tools = await again(attempt) }, signal)
              return tools
            },
          })
          return true
        } catch {
          return false // its connect reports what is wrong with the entry
        }
      }
      const connections = eligible.map(server => {
        // Recorded when queued, so a save during start-up does not connect it twice.
        lastAttempted.set(server.name, structuredClone(server))
        return holdUntilCalled(server) ? undefined : start(server, 'Initial connect', !!background)
      })
      // Preserve the original deadline for the first model request, even
      // when the agent can already accept input and run system work.
      const discovery = withDeadline(Promise.allSettled(connections), MCP_CONNECT_BUDGET_MS, () => {
        if (signal.aborted) return
        console.error(`[AgentRuntimeBuilder][MCP] Connect budget (${MCP_CONNECT_BUDGET_MS}ms) exceeded for ${config.name} — pending MCP servers will keep connecting in the background`)
        try { workspace.insertLog('error', 'mcp', 'connect_timeout', null, `MCP connect budget exceeded after ${MCP_CONNECT_BUDGET_MS}ms — pending servers recover in background`) } catch { /* ignore */ }
      })
      if (background) background.push(discovery)
      else await discovery
    } catch (err) {
      // Setup-level failure (not a single server): keep the manager and its
      // scratch dir so mcp_install can still hot-load. Per-server failures are already isolated above.
      console.error(`[AgentRuntimeBuilder][MCP] setup failed for ${config.name} — keeping the MCP manager for later installs:`, err)
      try { workspace.insertLog('error', 'mcp', 'setup_failed', null, String(err instanceof Error ? err.message : err).slice(0, 200)) } catch { /* ignore */ }
    }
    return runtime
  }

  /**
   * Interactive HTTP-OAuth sign-in for an http+oauth server, before its
   * connect.
   *
   * 1. Capture-on-attach: with an app-level store, a token signed in there is
   *    sealed into this agent first, so the silent connect finds it.
   * 2. With a live executor (an agent's mcp_install / mcp_restart, or a
   *    reconcile after its config write) and no stored token: the shared
   *    consent gate raises the `mcp_oauth_signin` HIL request.
   * 3. On approval the flow runs here, with this process's loopback callback.
   *    The daemon opens no browser itself: it raises a second HIL
   *    request, `mcp_oauth_authorize`, whose input carries the authorize URL;
   *    the client opens it. It stays pending until the callback lands or the
   *    flow ends: approving means "opened" and re-raises it, denying cancels
   *    the flow, and the runtime ends it with settleHilTask (`completed`,
   *    never an approval).
   *
   * No executor (initial connect, owner restart): never prompts. Never throws:
   * every failure leaves the connect to fail plainly with the sign-in status.
   * One sign-in per server at a time: a concurrent call for the same server
   * waits for the one in flight, then connects with whatever it stored.
   */
  private async prepareHttpOAuth(params: PrepareHttpOAuthParams & { inFlight: Map<string, Promise<OAuthReadiness>> }): Promise<OAuthReadiness> {
    // A non-interactive caller (initial connect, owner restart) never prompts
    // and never waits on an interactive sign-in in flight.
    if (!params.executor) return this.prepareHttpOAuthOnce(params)
    const key = `${params.serverCfg.name} ${canonicalizeServerUrl(params.url)}`
    const pending = params.inFlight.get(key)
    if (pending) return pending
    const run = this.prepareHttpOAuthOnce(params).finally(() => { params.inFlight.delete(key) })
    params.inFlight.set(key, run)
    return run
  }

  private async prepareHttpOAuthOnce(params: PrepareHttpOAuthParams): Promise<OAuthReadiness> {
    const { serverCfg, url, workspace, agentStore, executor } = params
    const serverName = serverCfg.name
    const settingsStore = this.settingsSignIn(params.registration)
    const signInStore = settingsStore ?? agentStore
    // The connect reads the agent's store only: a Settings sign-in is copied there first.
    const copyToAgent = async () => { if (settingsStore) await copyOAuthRecord(settingsStore, agentStore, url) }
    const log = (level: 'info' | 'warn', message: string): void => {
      ;(level === 'warn' ? console.warn : console.log)(`[AgentRuntimeBuilder][MCP] ${message}`)
      try { workspace.insertLog(level, 'mcp', 'oauth_signin', serverName, message.slice(0, 500)) } catch { /* non-fatal */ }
    }

    try {
      await copyToAgent()
    } catch (err) {
      log('warn', `OAuth capture-on-attach failed for "${serverName}": ${err instanceof Error ? err.message : String(err)}`)
    }

    if (params.signal.aborted) return 'unknown'
    const gateExecutor = executor && params.restoreState
      ? { requestApproval: (n: string, i: unknown, o?: { canAlwaysApprove?: boolean }) => executor.requestApproval(n, i, { ...o, restoreState: true }) }
      : executor
    try {
      await gateInteractiveOAuthSignIn({
        server: { name: serverName, url },
        executor: gateExecutor,
        isAlreadySignedIn: async () => !!(await agentStore.get(url))?.tokens || params.signal.aborted,
        ...(ownerClientFile(params.registration) ? { canSignIn: () => ownerClientReady(signInStore, url, oauthClientOpts(params.registration)) } : {}),
        runInteractiveFlow: async () => {
          if (params.signal.aborted) return false
          const authorized = await this.runInteractiveOAuthFlow({
            serverName,
            url,
            oauth: oauthClientOpts(params.registration),
            executor: executor!,
            store: signInStore,
            signIns: params.signIns,
            restoreState: params.restoreState,
            log,
          })
          if (authorized) await copyToAgent()
          return authorized
        },
        log,
      })
    } catch (err) {
      log('warn', `OAuth sign-in failed for "${serverName}": ${err instanceof Error ? err.message : String(err)}`)
    }
    if (params.signal.aborted) return 'unknown'
    try {
      if ((await agentStore.get(url))?.tokens) return 'signed_in'
      // No owner client: the connect's "is not stored" error is final, no sign-in is pending.
      return await ownerClientReady(signInStore, url, oauthClientOpts(params.registration)) ? 'no_token' : 'no_client'
    } catch {
      return 'unknown' // locked keystore: the connect reports it
    }
  }

  private async runInteractiveOAuthFlow(params: {
    serverName: string
    url: string
    oauth: McpHttpOAuthClientOpts
    executor: AgentExecutor
    store: McpOAuthStore
    signIns: Set<AbortController>
    restoreState: boolean
    log: (level: 'info' | 'warn', message: string) => void
  }): Promise<boolean> {
    const { serverName, url, executor, log } = params
    const controller = new AbortController()
    params.signIns.add(controller)
    // The pending authorize request, if any. Its input object is the
    // identity the settle looks it up by.
    let authorizeInput: AuthorizeInput | null = null
    let finished = false
    // Approve ("opened") re-raises the request once so the URL stays on screen;
    // a second approve only acknowledges, so an auto-approver cannot cycle.
    let reraised = false
    const raise = (input: AuthorizeInput): void => {
      authorizeInput = input
      void executor.requestApproval(MCP_OAUTH_AUTHORIZE_APPROVAL, input, { canAlwaysApprove: false, restoreState: params.restoreState })
        .then((approved) => {
          // Settled by the runtime (callback landed, flow ended, superseded):
          // a newer request or nothing is pending now.
          if (finished || authorizeInput !== input) return
          if (approved) {
            // "Opened": the page is open, the flow still waits for its callback.
            log('info', `OAuth authorization page for "${serverName}" opened — waiting for the callback.`)
            if (reraised) {
              authorizeInput = null
              return
            }
            reraised = true
            raise({ ...input })
          } else if (!controller.signal.aborted) {
            // Denied, or drained by agent teardown: stop waiting.
            controller.abort()
          }
        }, () => { if (!finished && authorizeInput === input && !controller.signal.aborted) controller.abort() })
    }
    const io: McpHttpOAuthIO = {
      openUrl: (authorizeUrl) => {
        // One authorize request per flow: a repeated redirect replaces it.
        const previous = authorizeInput
        authorizeInput = null
        reraised = false
        if (previous) settlePendingApproval(executor, previous, 'Superseded by a new authorization URL')
        log('info', `OAuth sign-in for "${serverName}" approved — authorization URL raised as a "${MCP_OAUTH_AUTHORIZE_APPROVAL}" request; open it to continue.`)
        raise({ server: serverName, url: shownMcpUrl(url), authorize_url: authorizeUrl })
      },
      log: (message) => console.log(message),
    }
    let flow: { authorized: boolean; error?: string }
    try {
      flow = await this.mcpHttpOAuthFlow(url, params.store, io, {
        ...params.oauth,
        signal: controller.signal,
      })
    } catch (err) {
      flow = { authorized: false, error: err instanceof Error ? err.message : String(err) }
    } finally {
      params.signIns.delete(controller)
    }
    // The authorize request ends with the flow: the callback landed, or the
    // flow stopped without it. A request someone denied is already gone.
    finished = true
    if (authorizeInput) settlePendingApproval(executor, authorizeInput, flow.authorized ? 'Authorization completed' : `Authorization did not complete: ${flow.error ?? 'unknown'}`)
    if (!flow.authorized) {
      log('warn', `OAuth sign-in for "${serverName}" did not complete: ${flow.error ?? 'unknown'}`)
      return false
    }
    log('info', `OAuth sign-in for "${serverName}" complete.`)
    return true
  }

  /**
   * The one decision on where a server's sign-in is kept: a Settings server's in
   * the app store, shared by its agents. Null for an agent's own server, also one
   * with the same name as another agent's: its sign-in stays in that agent.
   */
  private settingsSignIn(registration: McpServerRegistration | undefined): McpOAuthStore | null {
    return (registration && this.mcpOAuthAppStore?.forServer(registration.name)) ?? null
  }

  /**
   * Whether an agent's stored sign-in is a copy of the owner's: marked, or stored
   * before copies were marked and the same as that of the server in the settings.
   */
  private async isOwnersSignIn(serverName: string, stored: McpOAuthRecord): Promise<boolean> {
    if (stored.fromSettings) return true
    const registration = this.getMcpRegistrations().find(r => r.name === serverName)
    if (!registration) return false
    const url = stored.serverUrl ?? registration.url
    const owned = url ? await this.mcpOAuthAppStore?.forServer(serverName).get(url) : undefined
    return !!owned && sameSignIn(stored, owned)
  }

  /**
   * An agent's sign-in to one server. A copy of the owner's is there only for
   * the server of the settings, and while the owner allows it (`allowed`):
   * otherwise it reads as signed out and nothing of it is written.
   */
  private agentSignInStore(workspace: AdfWorkspace, serverName: string, keyRef: DerivedKeyRef, allowed: () => boolean): McpOAuthStore {
    const store = new AgentKeystoreOAuthStore(workspace, serverName, keyRef.current)
    const inSettings = (): boolean => this.getMcpRegistrations().some(r => r.name === serverName)
    const forSettings = inSettings()
    return {
      get: async (url) => {
        const record = await store.get(url)
        if (!record || !await this.isOwnersSignIn(serverName, record)) return record
        if (!record.fromSettings) await store.save(url, { ...record, fromSettings: true })
        return inSettings() && allowed() ? { ...record, fromSettings: true } : undefined
      },
      save: async (url, record) => {
        if (forSettings && !(inSettings() && allowed())) {
          // Only a refresh of the agent's own sign-in goes on: its provider may have ended the old token.
          const kept = store.stored()
          if (record.fromSettings || !kept || await this.isOwnersSignIn(serverName, kept)) return
        }
        await store.save(url, record)
      },
      invalidate: (url, scope) => store.invalidate(url, scope),
    }
  }

  private getMcpRegistrations(): McpServerRegistration[] {
    return mcpRegistrations(this.settings)
  }

  private getComputeRoutingSettings(network: NetworkRule | undefined): ComputeSettings {
    return computeRoutingSettings(this.settings?.get('compute'), network)
  }

  private async registerChannelAdapters(
    workspace: AdfWorkspace,
    config: AgentConfig,
    keyRef: DerivedKeyRef,
    background?: Promise<unknown>[],
  ): Promise<{ manager: ChannelAdapterManager | null }> {
    const registrations = this.getAdapterRegistrations()
    if (registrations.length === 0) return { manager: null }

    const manager = new ChannelAdapterManager()

    manager.on('log', (adapterType, entry) => {
      const level = entry.level === 'system' ? 'info' : entry.level
      try { workspace.insertLog(level, 'adapter', null, adapterType, entry.message) } catch { /* ignore */ }
    })
    manager.on('status-changed', (adapterType, status, error) => {
      if (status === 'error') {
        try { workspace.insertLog('error', 'adapter', 'status', adapterType, error ?? 'Adapter entered error state') } catch { /* ignore */ }
      }
    })

    // Adapters are independent of one another — start them in parallel.
    // Failures degrade to adapter-error status; the agent still starts.
    const configuredAdapters = config.adapters ?? {}
    const envelopesLocked = detectLockedEnvelopes(workspace).length > 0
    await Promise.allSettled(withAgentEnabledAdapterRegistrations(registrations, configuredAdapters).map(async (registration) => {
      const adapterType = registration.type
      const adapterConfig = getEnabledAgentAdapterConfig(configuredAdapters, adapterType)
      if (!adapterConfig) return

      // Envelope-sealed credentials that this process cannot unlock resolve to
      // null — the adapter would fail fast and never recover. Mark it errored
      // with a clear message instead of attempting.
      if (envelopesLocked && adapterCredentialsLocked(workspace, adapterType, keyRef.current)) {
        console.error(`[AgentRuntimeBuilder][Adapter] Skipping "${adapterType}" for ${config.name} — envelope-sealed credentials are locked`)
        try { workspace.insertLog('error', 'adapter', 'credentials_locked', adapterType, 'Envelope-sealed credentials are locked in this process — adapter not started') } catch { /* ignore */ }
        await manager.startAdapter(adapterType, () => createLockedCredentialsAdapter(adapterType), adapterConfig, workspace, keyRef.current)
        return
      }

      const createFn = (await this.resolveAdapterFactory(adapterType, registration)) ?? (() => createUnavailableAdapter(adapterType))

      // startAdapter installs the managed entry synchronously. Await factory
      // resolution above, so a stop or config edit can always find it.
      const started = manager.startAdapter(adapterType, createFn, adapterConfig, workspace, keyRef.current)
        .then(ok => {
          if (ok) console.log(`[AgentRuntimeBuilder][Adapter] Started "${adapterType}" for ${config.name}`)
        })
        .catch(err => {
          console.error(`[AgentRuntimeBuilder][Adapter] Failed to start "${adapterType}" for ${config.name}:`, err)
          try { workspace.insertLog('error', 'adapter', 'start_failed', adapterType, String(err instanceof Error ? err.message : err).slice(0, 200)) } catch { /* ignore */ }
        })
      if (background) background.push(started)
      else await started
    }))

    // Keep the manager alive even with zero running adapters: the agent may
    // enable an adapter later via config, and reconcile() needs a live manager
    // (and its inbound wiring) to start it without an app restart.
    return { manager }
  }

  /**
   * After sealed credentials unlock: replace every locked-credentials stub
   * adapter with the real one (stop the stub, then reconcile starts the
   * enabled adapter with its registered factory). Returns the types restarted.
   */
  async restartLockedAdapters(manager: ChannelAdapterManager, workspace: AdfWorkspace): Promise<string[]> {
    const locked = manager.getStates()
      .filter(state => state.status === 'error' && state.error?.startsWith(LOCKED_ADAPTER_ERROR_PREFIX))
      .map(state => state.type)
    if (locked.length === 0) return []
    for (const type of locked) await manager.stopAdapter(type)
    await manager.reconcile({
      registrations: this.getAdapterRegistrations(),
      adaptersConfig: workspace.getAgentConfig().adapters,
      workspace,
      derivedKey: this.builtByWorkspace.get(workspace)?.keyRef.current ?? null,
      resolveFactory: (type, reg) => this.resolveAdapterFactory(type, reg),
    })
    return locked
  }

  /**
   * The owner unlocked (Buffer) or locked (null) the agent's legacy-password
   * keystore after it started. An agent can load first and be unlocked later
   * (autostart), so this updates the key every
   * builder-created consumer reads (MCP env, credential files and OAuth store,
   * channel adapters, AdfCallHandler identity and signing), hands it to the
   * mesh registration, and restarts the consumers that could not read their
   * credentials without it. The provider is RuntimeService's to rebuild.
   * Every restart is logged to the console and the agent's adf_logs.
   */
  async applyDerivedKey(agent: object, derivedKey: Buffer | null): Promise<DerivedKeyApplyResult> {
    const state = this.builtAgents.get(agent)
    if (!state) return { applied: false, adaptersRestarted: [], mcpReconnected: [] }
    const previous = state.keyRef.current
    state.keyRef.current = derivedKey
    emitAgentDerivedKeyChanged(state.workspace, derivedKey)
    if (!derivedKey) {
      // Password removed or identity wiped: running adapters that read their
      // credentials through the old key (they have stored credentials) were
      // started with it in their context; restart those without it. An
      // adapter with no stored credential never used the key and keeps
      // running. After a wipe no credential is left, so nothing restarts (as
      // in Studio); an adapter that needs one fails at its next start.
      const adaptersRestarted = previous ? await this.restartAdaptersWithKey(state, null) : []
      return { applied: true, adaptersRestarted, mcpReconnected: [] }
    }

    const { workspace, label } = state
    // A credential row this unlock opened: unreadable with the old key, readable now.
    const opened = (purpose: string): boolean => {
      try {
        return workspace.getIdentityDecrypted(purpose, previous) === null
          && workspace.getIdentityDecrypted(purpose, derivedKey) !== null
      } catch {
        return false
      }
    }
    const config = workspace.getAgentConfig()

    const adaptersRestarted: string[] = []
    if (state.adapterManager) {
      const registrations = this.getAdapterRegistrations()
      for (const registration of registrations) {
        const type = registration.type
        if (!getEnabledAgentAdapterConfig(config.adapters ?? {}, type)) continue
        if (!workspace.listIdentityPurposes(`adapter:${type}:`).some(opened)) continue
        try { await state.adapterManager.stopAdapter(type) } catch { /* reconcile retries the start */ }
        adaptersRestarted.push(type)
      }
      if (adaptersRestarted.length > 0) {
        try {
          await state.adapterManager.reconcile({
            registrations,
            adaptersConfig: config.adapters,
            workspace,
            derivedKey,
            resolveFactory: (type, reg) => this.resolveAdapterFactoryUnlessLocked(type, reg, workspace, derivedKey),
          })
        } catch (err) {
          console.error(`[AgentRuntimeBuilder][Adapter] Restart after unlock failed for ${label}:`, err)
        }
      }
    }

    const mcpReconnected: string[] = []
    const registeredNames = new Set(this.getMcpRegistrations().map(r => r.name))
    for (const server of config.mcp?.servers ?? []) {
      if (!registeredNames.has(server.name) && !server.source) continue
      if (!workspace.listIdentityPurposes(`mcp:${server.name}:`).some(opened)) continue
      // It reads them when it starts.
      if (state.mcpManager?.awaitsFirstCall(server.name)) continue
      try {
        await state.connectMcpServer(server.name, 'Credentials unlocked')
        mcpReconnected.push(server.name)
      } catch (err) {
        console.error(`[AgentRuntimeBuilder][MCP] Reconnect after unlock failed for "${server.name}" (${label}):`, err instanceof Error ? err.message : err)
      }
    }

    const message = `Keystore unlocked for ${config.name}.` +
      (adaptersRestarted.length ? ` Restarted adapters: ${adaptersRestarted.join(', ')}.` : '') +
      (mcpReconnected.length ? ` Reconnected MCP servers: ${mcpReconnected.join(', ')}.` : '')
    console.log(`[AgentRuntimeBuilder] ${message}`)
    try { workspace.insertLog('info', 'runtime', 'keystore_unlocked', null, message.slice(0, 500)) } catch { /* non-fatal */ }
    return { applied: true, adaptersRestarted, mcpReconnected }
  }

  /**
   * Restart the running adapters of the agent that have stored credentials
   * (`adapter:<type>:*`, the rows they read through the key) with
   * `derivedKey` in their context (an adapter keeps the key it started
   * with). Logged to the console and adf_logs. Returns the types restarted.
   */
  private async restartAdaptersWithKey(state: BuiltAgentState, derivedKey: Buffer | null): Promise<string[]> {
    const manager = state.adapterManager
    if (!manager) return []
    const { workspace, label } = state
    const usesKey = (type: string): boolean => workspace.listIdentityPurposes(`adapter:${type}:`).some(p => p.startsWith(`adapter:${type}:`))
    const running = manager.getStates().map(s => s.type).filter(usesKey)
    if (running.length === 0) return []
    for (const type of running) {
      try { await manager.stopAdapter(type) } catch { /* reconcile retries the start */ }
    }
    try {
      await manager.reconcile({
        registrations: this.getAdapterRegistrations(),
        adaptersConfig: workspace.getAgentConfig().adapters,
        workspace,
        derivedKey,
        resolveFactory: (type, reg) => this.resolveAdapterFactoryUnlessLocked(type, reg, workspace, derivedKey),
      })
    } catch (err) {
      console.error(`[AgentRuntimeBuilder][Adapter] Restart after the keystore key changed failed for ${label}:`, err)
    }
    const message = `Keystore key dropped for ${label}. Restarted adapters without it: ${running.join(', ')}.`
    console.log(`[AgentRuntimeBuilder] ${message}`)
    try { workspace.insertLog('info', 'runtime', 'keystore_key_dropped', null, message.slice(0, 500)) } catch { /* non-fatal */ }
    return running
  }

  /** resolveAdapterFactory, but the locked-credentials stub while this adapter's sealed credentials cannot be read. */
  private async resolveAdapterFactoryUnlessLocked(
    adapterType: string,
    registration: AdapterRegistration,
    workspace: AdfWorkspace,
    derivedKey: Buffer | null,
  ): Promise<CreateAdapterFn | null> {
    if (detectLockedEnvelopes(workspace).length > 0 && adapterCredentialsLocked(workspace, adapterType, derivedKey)) {
      try { workspace.insertLog('error', 'adapter', 'credentials_locked', adapterType, 'Envelope-sealed credentials are locked in this process — adapter not started') } catch { /* ignore */ }
      return () => createLockedCredentialsAdapter(adapterType)
    }
    return this.resolveAdapterFactory(adapterType, registration)
  }

  private async resolveAdapterFactory(
    adapterType: string,
    registration: AdapterRegistration,
  ): Promise<CreateAdapterFn | null> {
    try {
      const builtIn = await loadBuiltInAdapter(adapterType)
      if (builtIn) return builtIn

      const installed = registration.npmPackage
        ? this.adapterPackageResolver.getInstalled(registration.npmPackage)
        : null
      if (installed && registration.npmPackage) {
        const mod = require(join(installed.installPath, 'node_modules', registration.npmPackage))
        return mod.createAdapter ?? mod.default?.createAdapter ?? null
      }
    } catch (err) {
      console.error(`[AgentRuntimeBuilder][Adapter] Failed to load "${adapterType}":`, err)
      return null
    }
    console.warn(`[AgentRuntimeBuilder][Adapter] No createAdapter() found for "${adapterType}"`)
    return null
  }

  private getAdapterRegistrations(): AdapterRegistration[] {
    return withBuiltInAdapterRegistrations(this.settings?.get('adapters') as AdapterRegistration[] | undefined)
  }

  private wireFetchMiddleware(
    registry: ToolRegistry,
    workspace: AdfWorkspace,
    agentId: string,
    adfCallHandler: AdfCallHandler | null,
  ): void {
    if (!this.codeSandboxService || !adfCallHandler) return
    const fetchTool = registry.get('sys_fetch') as SysFetchTool | undefined
    fetchTool?.setMiddlewareDeps?.({
      codeSandboxService: this.codeSandboxService,
      adfCallHandler,
      agentId,
      getSecurityConfig: () => workspace.getAgentConfig().security,
      // The daemon control API is ALWAYS blocked on loopback; the agent's own
      // served mesh origin (/agents/{handle}/) is ALWAYS allowed — even when
      // allow_local_fetch is false.
      getFetchGuardContext: () => {
        const meshPort = Number(this.settings?.get('meshPort')) || 7295
        const handle = workspace.getAgentConfig().handle
        const daemonPort = Number(process.env.ADF_DAEMON_PORT) || 7385
        return { daemonPort, ownOrigin: handle ? { port: meshPort, pathPrefix: `/agents/${handle}/` } : undefined }
      },
    })
  }
}

function describeHostEnv(): string {
  try {
    const env = resolveHostEnv()
    return `Host environment (target='host'): ${env.osLabel} ${env.release}, shell: ${env.shell.label} (${env.shell.family}). Adjust commands to match the host OS and shell when targeting 'host'.`
  } catch {
    return 'Host environment (target=\'host\'): details unavailable.'
  }
}

/**
 * B1 interim hardening: names of envelopes that are still sealed after the
 * unlock attempt. 'locked'/'foreign' both mean this process cannot read the
 * rows they cover — credentials would silently resolve to null.
 */
export function detectLockedEnvelopes(workspace: AdfWorkspace): string[] {
  try {
    if (!workspace.hasEnvelopes()) return []
    const locked: string[] = []
    for (const name of ['identity', 'credentials'] as const) {
      const state = workspace.getEnvelopeState(name)
      if (state === 'locked' || state === 'foreign') locked.push(`${name}: ${state}`)
    }
    return locked
  } catch {
    // Best-effort detection — never block the load on introspection failure.
    return []
  }
}

/**
 * True when the adapter's per-agent keystore credentials exist but every one
 * of them decrypts to null (envelope-sealed rows this process cannot unlock).
 * Adapter credentials live only in the agent's identity, so there is no
 * fallback: starting such an adapter would fail fast and never recover.
 */
function adapterCredentialsLocked(
  workspace: AdfWorkspace,
  adapterType: string,
  derivedKey: Buffer | null,
): boolean {
  try {
    const purposes = workspace.listIdentityPurposes(`adapter:${adapterType}:`)
    if (purposes.length === 0) return false
    return purposes.every(purpose => workspace.getIdentityDecrypted(purpose, derivedKey) === null)
  } catch {
    return false
  }
}

/** Error prefix of the locked-credentials stub adapter (recognized for restart after unlock). */
export const LOCKED_ADAPTER_ERROR_PREFIX = 'credentials locked'

/** What the owner does to unlock sealed credentials on a daemon. */
export const CREDENTIALS_UNLOCK_HINT =
  'Make the owner identity available: `adf identity restore` (seed phrase) or `adf identity unlock` (passphrase file), or /identity in the TUI.'

/**
 * Stub adapter whose start() rejects with a clear "credentials locked"
 * message: startAdapter records the error status/log without ever attempting
 * a real connection.
 */
function createLockedCredentialsAdapter(adapterType: string): ChannelAdapter {
  const error = `${LOCKED_ADAPTER_ERROR_PREFIX} — envelope-sealed credentials for "${adapterType}" cannot be decrypted in this process. ${CREDENTIALS_UNLOCK_HINT} The adapter restarts automatically once they unlock.`
  return {
    start: async () => { throw new Error(error) },
    stop: async () => {},
    send: async () => ({ success: false, error }),
    canDeliver: () => false,
    status: () => 'error',
  }
}

/**
 * Seal an app-level OAuth record into the agent keystore, stamped with the
 * canonical server URL (the agent store is keyed by server NAME and returns no
 * token minted for another endpoint). Same contract as DaemonAppOAuthStore,
 * for the app store's view of one server (`forServer(name)`). Nothing to do
 * when the app store holds nothing for it.
 */
async function copyOAuthRecord(appStore: McpOAuthStore, agentStore: McpOAuthStore, serverUrl: string): Promise<void> {
  const record = await appStore.get(serverUrl)
  if (record) await agentStore.save(serverUrl, { ...record, serverUrl: canonicalizeServerUrl(serverUrl), fromSettings: true })
}

/** Whether one record comes from the other: refreshed tokens differ, the client or a token stays. */
function sameSignIn(a: McpOAuthRecord, b: McpOAuthRecord): boolean {
  const client = a.clientInformation?.client_id
  return client ? client === b.clientInformation?.client_id : !!a.tokens && a.tokens.access_token === b.tokens?.access_token
}

/** Settle the still-pending HIL request whose input is `input` (no human decision; no-op when gone). */
function settlePendingApproval(executor: AgentExecutor, input: unknown, note: string): void {
  try {
    const pending = executor.getPendingApprovals().find(request => request.input === input)
    if (pending) executor.settleHilTask(pending.requestId, note)
  } catch { /* executor already torn down */ }
}
