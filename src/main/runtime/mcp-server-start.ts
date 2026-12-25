/**
 * How an agent's MCP server starts: what it is set up as at this moment, where
 * it may run, and everything its process or connection needs. Each start asks
 * here, whatever its cause. The builder decides when a server starts and what
 * becomes of its tools; McpClientManager runs it.
 */

import type { PodmanService } from '../services/podman.service'
import type { UvManager } from '../services/uv-manager'
import type { McpClientManager, McpConnectOptions } from '../services/mcp-client-manager'
import type { AgentCredentialStore } from '../services/mcp-server-home'
import { McpAccessError, readOnce, serverUse, type AgentIdentity, type AgentServerUse } from '../services/mcp-access'
import type { AdfWorkspace } from '../adf/adf-workspace'
import type { RuntimeSettingsStore } from './runtime-service'
import type { AgentConfig, McpServerConfig } from '../../shared/types/adf-v02.types'
import type { McpServerRegistration } from '../../shared/types/ipc.types'
import type { NetworkRule } from '../../shared/utils/agent-network'
import { isolatedContainerName, containerWorkspacePath, containerAgentHome } from '../services/podman.service'
import { prepareServerDir } from '../utils/scratch-dir'
import { resolveMcpEnvVars, resolveMcpSpawnConfig, resolveWindowsCommandPath, startsPackageRunner, type McpInstalls } from '../services/mcp-spawn-utils'
import { PodmanStdioTransport } from '../services/podman-stdio-transport'
import { prepareAgentMcpContainer } from '../services/mcp-container-ready'
import { containerLinkedFileReader, hostLinkedFileReader } from '../services/mcp-linked-files'
import { computeRoutingSettings, runsOnHost, shouldContainerize, shouldIsolate, isServerForceShared, hostDenialReason, needsHostApproval, type ComputeSettings } from '../services/container-routing'
import { resolveContainerCommand } from '../services/container-command-resolver'
import { isRoutableMcpServer, mcpConnectionHash } from '../services/mcp-tool-sync'
import { approvedExactly, restartWays } from '../../shared/utils/mcp-host-approval'
import { hostSafeEnv } from '../../shared/utils/mcp-host-env'
import { mcpUrlProblem, pinServerConfigToRegistration, registrationAppEnv } from '../../shared/utils/mcp-config'
import { materializeCredentialFiles, containerCredentialTarget } from '../services/mcp-credential-files'
import { inheritableEnv } from '../utils/child-env'
import { assertPypiSpec } from '../utils/pypi-spec'
import { mcpContainerHomeEnv, mcpHostHomeEnv, mcpServerContainerHome, mcpServerCredentials, mcpServerHostHome } from '../services/mcp-server-home'

/**
 * `interactive`: an agent call that may raise the OAuth sign-in now.
 * `deferSignIn`: an http+oauth server left without a token is marked
 * `needs_sign_in` and signed in on the agent's next turn instead.
 */
export interface McpConnectOpts {
  interactive: boolean
  deferSignIn?: boolean
  /** Interactive beside a turn (deferred sign-in): approvals use restoreState. */
  outsideTurn?: boolean
  /** Return on the first failure, keeping the normal retries in the background. */
  backgroundRetry?: boolean
  /** A restart: end the old process or start before this one is prepared. */
  endFirst?: boolean
  /** Nobody asked for this start (a load, a call, a retry): only a server that is set up starts, see isRoutableMcpServer. */
  onlySetUp?: boolean
}

/** Where a server runs, as an install or restart reports it. */
export type McpLocation = 'host' | 'shared container' | 'isolated container' | 'remote http'

/** Whether an OAuth token is stored after the sign-in. */
export type OAuthReadiness = 'signed_in' | 'no_token' | 'no_client' | 'unknown'

export interface McpServerStartInputs {
  workspace: AdfWorkspace
  /** The agent's file, or its ID when it has none. */
  filePath: string
  manager: McpClientManager
  scratchDir: string
  /** The agent's network limit, and why it may then not use a server outside its own workspace. */
  network: { rule: () => NetworkRule | undefined; refusal: () => string | null }
  settings: RuntimeSettingsStore | undefined
  podman: PodmanService | null | undefined
  uvManager: UvManager | null | undefined
  installs: McpInstalls
  /** The agent's keystore. */
  credentials: AgentCredentialStore
  /** The agent's stored values. */
  identity: AgentIdentity
  /** Why the owner's approval does not cover this use of a Settings server, or null. */
  accessProblem: (use: AgentServerUse) => string | null
  /** The OAuth sign-in of a remote server, before it connects. */
  signIn: (cfg: McpServerConfig, url: string, registration: McpServerRegistration | undefined, opts: McpConnectOpts, signal: AbortSignal) => Promise<OAuthReadiness>
}

/** The servers registered in Settings. */
export function mcpRegistrations(settings: RuntimeSettingsStore | undefined): McpServerRegistration[] {
  return (settings?.get('mcpServers') as McpServerRegistration[] | undefined) ?? []
}

export function createMcpServerStart({ workspace, filePath, manager, scratchDir, network, settings, podman, uvManager, installs, credentials, identity, accessProblem, signIn }: McpServerStartInputs) {
  // The folders of npx and uvx servers that run on the host by approval.
  const serverDirs = new Map<string, string>()
  // Server name → the mcpConnectionHash of its last start.
  const startedWith = new Map<string, string>()

  // Where a server runs, for its entry as the runtime uses it (`cfg`: the
  // registration's, or a copy of the agent file's before its env is
  // resolved: the approval is for that entry), under the settings of this moment.
  const placeServer = (cfg: McpServerConfig, registration: McpServerRegistration | undefined, agentConfig: AgentConfig) => {
    const limit = network.rule()
    const routing: ComputeSettings = { ...computeRoutingSettings(settings?.get('compute'), limit), ...(registration ? { registeredServers: [cfg.name] } : {}) }
    const willContainerize = cfg.transport !== 'http' && shouldContainerize(cfg.name, cfg, agentConfig, routing)
    const isolated = shouldIsolate(agentConfig, limit) && !isServerForceShared(cfg)
    const location: McpLocation = cfg.transport === 'http' ? 'remote http'
      : runsOnHost(cfg, agentConfig, routing, !!podman) ? 'host'
        : isolated ? 'isolated container' : 'shared container'
    const envApproved = !registration && approvedExactly(cfg.name, cfg, routing, agentConfig.id)
    return {
      willContainerize,
      isolated,
      location,
      hostDenied: cfg.transport === 'http' ? undefined : hostDenialReason(cfg.name, cfg, agentConfig, routing) ?? undefined,
      byApproval: !willContainerize && needsHostApproval(cfg, agentConfig, routing),
      /** Env from the agent file or its keystore, without what decides which code a host process loads (mcp-host-env.ts). */
      agentEnv: (env: Record<string, string>, fromFile: boolean, quiet = false): Record<string, string> => {
        if (location !== 'host' || (fromFile && envApproved)) return env
        const safe = hostSafeEnv(env)
        if (safe.dropped.length && !quiet) {
          const message = `Not passed to "${cfg.name}" on the host: ${safe.dropped.join(', ')}. An agent may not set variables that decide which code runs there. If the server needs them, set it up with them in ADF Studio → Settings → MCP servers.`
          console.warn(`[AgentRuntimeBuilder][MCP] ${message}`)
          try { workspace.insertLog('warn', 'mcp', 'env_dropped', cfg.name, message) } catch { /* non-fatal */ }
        }
        return safe.env
      },
    }
  }

  // What a server is now, asked before each start whatever its cause: its
  // entry in the agent's config, its registration in Settings, the network
  // limit and the place it runs in. Throws when it may not start at all, with
  // `onlySetUp` also when it is neither registered in Settings nor has a source.
  // SECURITY: for a Settings-registered server, the executable identity
  // (command/args/package/source/run_location/timeout/headers/...) comes
  // from the registration, never the agent-writable .adf copy — see
  // pinServerConfigToRegistration. The Settings "Runs on" toggle therefore
  // also governs Settings-managed servers even when the attach-time .adf
  // snapshot predates a location change.
  const resolveServer = (serverName: string, agentConfig: AgentConfig, onlySetUp: boolean) => {
    const entry = agentConfig.mcp?.servers?.find(s => s.name === serverName)
    if (!entry) throw new Error(`Server "${serverName}" not found.`)
    const registrations = mcpRegistrations(settings)
    const setUp = isRoutableMcpServer(entry, registrations)
    if (onlySetUp && !setUp) throw new Error(`"${serverName}" is no longer set up in ADF Studio → Settings → MCP servers.`)
    const registration = registrations.find(r => r.name === serverName)
    // A copy: what was checked is what starts, whatever happens to the config meanwhile.
    const cfg = structuredClone(registration
      ? pinServerConfigToRegistration(entry, registration, shouldIsolate(agentConfig, network.rule()))
      : entry)
    const refusal = !podman || cfg.transport !== 'stdio' || cfg.run_location || cfg.host_requested
      ? network.refusal() : null
    if (refusal) throw new Error(refusal)
    return { entry, registration, setUp, cfg, placement: placeServer(structuredClone(cfg), registration, agentConfig) }
  }
  // What the agent supplies to a server's environment: its file's `env` and
  // its stored values. The connect and the sign-in both take it from here, so
  // what the owner allowed is what the server gets. `problem`: not allowed.
  const agentEnvironment = ({ cfg, registration, placement }: Pick<ReturnType<typeof resolveServer>, 'cfg' | 'registration' | 'placement'>, quiet = false) => {
    const now = readOnce(identity)
    const file = placement.agentEnv(cfg.env ?? {}, true, quiet)
    const stored = placement.agentEnv(resolveMcpEnvVars(cfg, now.read), false, quiet)
    const problem = registration
      ? accessProblem(serverUse(cfg, registration, placement.location === 'host', file, stored, now))
      : null
    // The credential files too are written out as they were compared.
    return { file, stored, problem, credentials: { ...credentials, getDecrypted: now.read, hasRow: now.has } }
  }
  // A server that ran in this load moves only with a restart: nobody asked for its other starts there.
  const movedFrom = (place: McpLocation, serverName: string, { location, hostDenied }: ReturnType<typeof placeServer>): string | null => {
    if (location === place) return null
    if (place === 'host' && hostDenied) return hostDenied
    return `"${serverName}" is now set to run elsewhere (${location}, not ${place}). To move it, ${restartWays(workspace.getAgentConfig(), serverName)}`
  }
  /** What the owner and the agent can edit of a server, comparable, without what only Settings shows. */
  const setupOf = ({ entry, registration }: Pick<ReturnType<typeof resolveServer>, 'entry' | 'registration'>): string =>
    JSON.stringify([mcpConnectionHash(entry, registration, installs), registration && { ...registration, lastVerifiedAt: undefined, description: undefined, repo: undefined }])
  // Right before a host process starts: may the server, and the command checked for it, still run there?
  const hostStartProblem = ({ cfg, registration, setUp }: Pick<ReturnType<typeof resolveServer>, 'cfg' | 'registration' | 'setUp'>) => (): string | null => {
    const agentNow = workspace.getAgentConfig()
    try {
      return movedFrom('host', cfg.name, resolveServer(cfg.name, agentNow, setUp).placement)
        ?? movedFrom('host', cfg.name, placeServer(cfg, registration, agentNow))
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }
  }

  // Everything a start needs, from the settings, config and credentials of
  // this moment. Null when `signal` ended it. `place`: where it ran before;
  // throws when it no longer belongs there.
  const prepareServer = async (
    agentConfig: AgentConfig,
    serverName: string,
    connectOpts: McpConnectOpts,
    signal: AbortSignal,
    signInSignal: AbortSignal,
    place?: McpLocation,
  ) => {
    const resolved = resolveServer(serverName, agentConfig, connectOpts.onlySetUp === true)
    const setup = setupOf(resolved)
    const { entry, registration, setUp, cfg: connCfg, placement } = resolved
    const { willContainerize, isolated, location, hostDenied } = placement
    if (entry.transport !== 'http') startedWith.set(serverName, mcpConnectionHash(entry, registration, installs))
    manager.setHostDenied(serverName, hostDenied ?? null)
    const moved = place && movedFrom(place, serverName, placement)
    if (moved) throw new Error(moved)
    const checked = { cfg: structuredClone(connCfg), registration, setUp }
    const { file: fileEnv, stored: resolvedEnv, problem: notAllowed, credentials: checkedCredentials } = agentEnvironment(resolved)
    if (notAllowed) {
      try { workspace.insertLog('warn', 'mcp', 'needs_approval', serverName, notAllowed) } catch { /* non-fatal */ }
      throw new McpAccessError(notAllowed)
    }
    if (connCfg.env) connCfg.env = fileEnv
    // Whose credentials it uses decides where they live (mcp-server-home.ts).
    const { owner, files: credFiles } = mcpServerCredentials(connCfg, registration, agentConfig.id, checkedCredentials)

    const appEnv = registrationAppEnv(registration)
    const appEnvKeys = Object.keys(appEnv)
    if (appEnvKeys.length) connCfg.env = { ...connCfg.env, ...appEnv }

    const agentEnvKeys = Object.keys(resolvedEnv)
    if (agentEnvKeys.length) {
      connCfg.env = { ...connCfg.env, ...resolvedEnv }
    }

    // uv fetches a package that is not installed at the start: only one that could be installed.
    if (connCfg.transport !== 'http' && connCfg.pypi_package && !installs.uvxResolver?.getInstalled(connCfg.pypi_package)) assertPypiSpec(connCfg.pypi_package)
    let uvBinPath: string | undefined
    if (connCfg.transport !== 'http' && !(willContainerize && podman) && (connCfg.pypi_package || connCfg.command === 'uvx')) {
      try { uvBinPath = await uvManager?.ensureUv() } catch { /* uv not available */ }
      if (signal.aborted) return null
    }

    let transportOptions: McpConnectOptions | undefined
    let oauthReadiness: OAuthReadiness | null = null
    if (connCfg.transport === 'http') {
      if (connCfg.oauth && connCfg.url && !mcpUrlProblem(connCfg.url)) {
        oauthReadiness = await signIn(connCfg, connCfg.url, registration, connectOpts, signInSignal)
      }
    } else if (podman && willContainerize) {
      // connCfg (pinned to the registration for Settings-managed servers) —
      // never the agent-writable serverCfg — so a tampered .adf command/args
      // can't reach the container spawn.
      const containerCmd = resolveContainerCommand(connCfg)
      if (hostDenied) {
        try { workspace.insertLog('warn', 'mcp', 'host_denied', serverName, `Runs in the ${location}: ${hostDenied}`) } catch { /* non-fatal */ }
      }
      // Fail plainly — never silently fall back to host execution when
      // routing decided this server must be containerized.
      const podmanBin = await prepareAgentMcpContainer(podman, connCfg.name, isolated, agentConfig, filePath).catch((err: unknown) => {
        if (signal.aborted) return undefined
        throw err
      })
      if (signal.aborted) return null
      const containerName = isolated ? isolatedContainerName(agentConfig.name, agentConfig.id) : 'adf-mcp'
      // Materialize stored credential files into the server's home before spawn.
      const agentHome = containerAgentHome(isolated, agentConfig.id)
      const serverHome = mcpServerContainerHome(connCfg, agentHome)
      try { await podman.ensureWorkspace(containerName, serverHome) } catch { /* best effort */ }
      if (signal.aborted) return null
      await materializeCredentialFiles(
        credFiles,
        connCfg,
        containerCredentialTarget(podman, containerName, serverHome),
      )
      if (signal.aborted) return null
      if (podmanBin) {
        // Browser-dependent MCP servers need the container's browser
        // runtime env.
        let browserEnv: Record<string, string> = {}
        try { browserEnv = await podman.getBrowserRuntimeEnv(containerName) } catch { /* best effort */ }
        if (signal.aborted) return null
        transportOptions = {
          externalTransport: new PodmanStdioTransport({
            podmanBin,
            containerName,
            command: containerCmd.command,
            args: containerCmd.args,
            // Agent-scoped HOME first — an explicit serverCfg.env.HOME still
            // wins, except a server's own home (mcp-server-home.ts), last.
            env: { HOME: agentHome, ...connCfg.env, ...browserEnv, ...mcpContainerHomeEnv(connCfg, agentHome, connCfg.env) },
            cwd: containerWorkspacePath(isolated, agentConfig.id),
          }),
          linkedFileReader: containerLinkedFileReader(podman, containerName, containerWorkspacePath(isolated, agentConfig.id)),
        }
      }
    }

    if (!transportOptions && connCfg.transport !== 'http') {
      // Host credential materialization ONLY when routing actually chose
      // host — a container-intended server (e.g. builder constructed
      // without a podman service) must never write credentials to host.
      if (!willContainerize) {
        connCfg.env = { ...connCfg.env, ...mcpHostHomeEnv(connCfg, owner, { ...inheritableEnv(), ...connCfg.env }) }
        await materializeCredentialFiles(
          credFiles,
          connCfg,
          { kind: 'host', home: mcpServerHostHome(connCfg, owner) },
        )
      }
      const spawn = resolveMcpSpawnConfig(connCfg, {
        ...installs,
        uvBinPath,
      })
      if (spawn.command) connCfg.command = spawn.command
      if (spawn.args) connCfg.args = spawn.args
      transportOptions = { hostStartProblem: hostStartProblem(checked), byApproval: placement.byApproval }
      // Windows would look for a bare name in the working folder first.
      if (placement.byApproval && connCfg.command) connCfg.command = resolveWindowsCommandPath(connCfg.command)
      if (placement.byApproval && startsPackageRunner(connCfg.command ?? '', connCfg.args)) {
        // Nor does Windows then look for what the runner starts in the working folder.
        if (process.platform === 'win32') connCfg.env = { ...connCfg.env, NoDefaultCurrentDirectoryInExePath: '1' }
        transportOptions.createCwd = () => {
          const dir = prepareServerDir(serverDirs.get(serverName))
          serverDirs.set(serverName, dir)
          return dir
        }
        transportOptions.linkedFileReader = {
          ...hostLinkedFileReader(scratchDir),
          resolve: (ref) => hostLinkedFileReader(serverDirs.get(serverName) ?? scratchDir).resolve(ref),
        }
      }
    }

    if (signal.aborted) return null
    const options: McpConnectOptions = {
      ...transportOptions,
      signal,
      backgroundRetry: connectOpts.backgroundRetry,
      checkCurrent: () => {
        if (setupOf(resolveServer(serverName, workspace.getAgentConfig(), setUp)) !== setup) throw new Error(`"${serverName}" was edited while it was starting`)
      },
      // One that was started without being set up starts again without it.
      again: startAgain(serverName, location, setUp, signal),
      ...(registration ? {} : { signInMessage: `Authorization required — turn on the tool mcp_restart in this agent's settings (Tools), then ask the agent to restart "${serverName}". You are then asked to sign in.` }),
    }
    return { config: connCfg, options, location, hostDenied, oauthReadiness, appEnvKeys, agentEnvKeys }
  }
  const startAgain = (serverName: string, place: McpLocation | undefined, onlySetUp: boolean, signal: AbortSignal): NonNullable<McpConnectOptions['again']> => async (attempt) => {
    const now = await prepareServer(workspace.getAgentConfig(), serverName, { interactive: false, backgroundRetry: true, onlySetUp }, signal, signal, place)
    return now && attempt(now.config, now.options)
  }

  return { resolveServer, agentEnvironment, hostStartProblem, prepareServer, startAgain, serverDirs, startedWith }
}
