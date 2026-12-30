// The fleet map over the daemon API: mesh debug view, fleet status rows,
// token burn, the aggregate poll, recent tools, owner messages, adapter
// states and restarts, peer reads, and the emergency stop.
//
//   GET  /fleet/mesh?debug=1&sinceSeq=      MESH_STATUS
//   GET  /fleet/status                      MESH_FLEET_STATUS
//   GET  /fleet/burn                        MESH_TOKEN_BURN
//   POST /fleet/burn/hydrate                { burnTotals }  (the client key fleetMapState.burnTotals)
//   GET  /fleet/map?sinceSeq=               MESH_MAP_POLL: { debug, fleet, burn, adapters, peers }
//   GET  /fleet/recent-tools                MESH_GET_RECENT_TOOLS
//   POST /fleet/message                     { filePaths, content }  MESH_MESSAGE_AGENTS
//   GET  /fleet/adapters                    ADAPTER_GET_STATUS
//   POST /fleet/adapters/restart            { type, filePath? }  ADAPTER_RESTART
//   GET  /network/peers/health?url=         MESH_PEER_AGENT_HEALTH
//   GET  /network/peers/shared-file?baseUrl=&path=   MESH_PEER_SHARED_FILE
//   POST /runtime/emergency-stop            EMERGENCY_STOP
//   GET  /runtime/emergency-stop            EMERGENCY_STOP_STATUS
//
// Bodies are the ones Studio's handlers return (shared modules under
// src/main/services). Agents are addressed by file path, as the fleet map
// knows them; the daemon's paths are canonical (RuntimeService).

import { existsSync } from 'fs'
import type { FastifyInstance } from 'fastify'
import { appendOwnerMessageUnderLease } from '../../runtime/owner-message-append'
import { RuntimeGate } from '../../runtime/runtime-gate'
import type { RuntimeAgentEvent, RuntimeService } from '../../runtime/runtime-service'
import { mergeAdapterStates } from '../../services/adapter-status'
import { getFleetBurnService } from '../../services/fleet-burn.service'
import { killAllHostExecs } from '../../services/host-exec.service'
import { buildMeshStatus, type MeshStatusSource } from '../../services/mesh-status'
import { fetchPeerSharedFile, probePeerHealth } from '../../services/peer-fetch'
import { readRecentToolsFromWorkspace } from '../../services/recent-tools'
import { killAllTracked } from '../../utils/child-registry'
import { withDeadline } from '../../utils/concurrency'
import { canonicalizePath } from '../../utils/tracked-paths'
import { stopIncompleteError, stopToolCalls, stoppedToolCallsRunning } from '../../tools/tool-registry'
import { createDispatch, createEvent } from '../../../shared/types/adf-event.types'
import type { ContentBlock } from '../../../shared/types/provider.types'
import type { FleetMessageResult } from '../../../shared/types/ipc.types'
import type { AdapterState } from '../../../shared/types/channel-adapter.types'
import { gapDeps } from './gap-deps'
import type { DaemonRouteContext } from './index'
import { loadedAgentIndex } from './loaded-agents'
import { badRequest, serverError, stringParam } from './route-helpers'

/** MeshManager methods past DaemonVitalsMesh that these routes use when the daemon's mesh has them. */
interface MeshExtras {
  getDebugInfo?(): { messageLog: Array<{ seq?: number }> } & Record<string, unknown>
  disableMesh?(): void
}

interface Stoppable {
  stopAll?(): void
}

function canon(filePath: string): string {
  try { return canonicalizePath(filePath) } catch { return filePath }
}

/** The loaded agent for a file path (canonical compare), if any. */
function agentAt(runtime: RuntimeService, filePath: string): { id: string; filePath: string } | undefined {
  const key = canon(filePath)
  for (const agent of runtime.listAgents()) {
    if (agent.filePath && canon(agent.filePath) === key) return { id: agent.id, filePath: agent.filePath }
  }
  return undefined
}

function sinceSeqOf(raw: unknown): number | undefined | null {
  if (raw === undefined) return undefined
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 ? n : null
}

export function registerFleetRoutes(server: FastifyInstance, ctx: DaemonRouteContext): void {
  const { runtime, options, vitals, vitalsDeps } = ctx
  const mesh = options.mesh as (typeof options.mesh & MeshExtras) | undefined
  const index = loadedAgentIndex(runtime)

  const meshSource: MeshStatusSource = {
    isRunning: () => !!mesh?.isEnabled(),
    liveAgents: () => vitalsDeps.getLiveMeshAgents(),
    debugInfo: () => {
      if (mesh?.getDebugInfo) return mesh.getDebugInfo()
      const debug = options.networkService?.getStatus().debug as ReturnType<NonNullable<MeshExtras['getDebugInfo']>> | undefined
      if (debug) return debug
      throw new Error('Mesh debug info is not available on this daemon')
    },
  }

  const adapterStatus = () => {
    const sources: Array<{ filePath: string | null; states: AdapterState[] }> = []
    for (const agent of runtime.listAgents()) {
      if (!agent.filePath) continue
      try {
        sources.push({ filePath: agent.filePath, states: runtime.getAgentAdaptersDiagnostics(agent.id).states as AdapterState[] })
      } catch { /* unloaded meanwhile */ }
    }
    return mergeAdapterStates(sources)
  }

  server.get<{ Querystring: { debug?: string; sinceSeq?: string } }>('/fleet/mesh', async (request, reply) => {
    const sinceSeq = sinceSeqOf(request.query.sinceSeq)
    if (sinceSeq === null) return badRequest(reply, 'sinceSeq must be a non-negative integer')
    const debug = request.query.debug === '1' || request.query.debug === 'true'
    return buildMeshStatus(meshSource, { debug, sinceSeq })
  })

  server.get('/fleet/status', async (_request, reply) => {
    try { return await vitals.getFleetStatus() } catch (err) { return serverError(reply, err) }
  })

  server.get('/fleet/burn', async () => getFleetBurnService().getBurn())

  // Σ totals survive restarts: Studio keeps them in its client key
  // fleetMapState.burnTotals and hands them over once per session. Rates
  // start fresh (a rolling window cannot span a boot).
  server.post<{ Body: { burnTotals?: unknown } }>('/fleet/burn/hydrate', async (request, reply) => {
    const totals = request.body?.burnTotals
    if (!totals || typeof totals !== 'object' || Array.isArray(totals)) return badRequest(reply, 'burnTotals must be an object of file path → tokens')
    getFleetBurnService().hydrate(totals as Record<string, number>)
    return { success: true }
  })

  // The fleet map's 5 s poll in one round trip, each slice as its own route
  // answers. `sinceSeq` is the mesh message-log cursor.
  server.get<{ Querystring: { sinceSeq?: string } }>('/fleet/map', async (request, reply) => {
    const sinceSeq = sinceSeqOf(request.query.sinceSeq)
    if (sinceSeq === null) return badRequest(reply, 'sinceSeq must be a non-negative integer')
    const live = vitalsDeps.getFleetLiveSnapshot?.()
    const mapMeshSource = live ? { ...meshSource, liveAgents: () => live.meshAgents } : meshSource
    const [debug, fleet, adapters, peers] = await Promise.all([
      buildMeshStatus(mapMeshSource, { debug: true, sinceSeq }).catch(() => null),
      vitals.getFleetStatus(live),
      Promise.resolve().then(adapterStatus).catch(() => ({ adapters: [], perAgent: [] })),
      Promise.resolve().then(() =>
        options.networkService?.getFleetPeers?.() ?? options.networkService?.getDiscoveredRuntimes?.() ?? []
      ).catch(() => []),
    ])
    let burn: unknown = null
    try { burn = getFleetBurnService().getBurn() } catch { burn = null }
    return { debug, fleet, burn, adapters, peers }
  })

  // Mesh-registered agents first; loaded agents the mesh does not track are
  // read from their workspaces.
  server.get('/fleet/recent-tools', async () => {
    const result = (options.networkService?.getRecentTools?.(5) ?? {}) as Record<string, unknown>
    for (const agent of runtime.listLiveAgents()) {
      if (result[agent.filePath]) continue
      result[agent.filePath] = readRecentToolsFromWorkspace(agent.workspace, 5)
    }
    return result
  })

  // Owner → agent is plain chat, not mesh mail: the message rides the same
  // rails as typing in the chat panel (a real user turn, no inbox row). A
  // message to an agent that is not running starts it (review gate on); when
  // the start is refused (unreviewed, password-locked) the message is written
  // into its loop so it is the next thing the agent sees. An agent another
  // runtime runs is not written to: it fails with the holder's sentence.
  server.post<{ Body: { filePaths?: unknown; content?: unknown } }>('/fleet/message', async (request): Promise<FleetMessageResult> => {
    const delivered: string[] = []
    const failed: { filePath: string; error: string }[] = []
    const filePaths = Array.isArray(request.body?.filePaths) ? (request.body.filePaths as unknown[]).filter((p): p is string => typeof p === 'string') : []
    const content = typeof request.body?.content === 'string' ? request.body.content : ''
    if (!content.trim()) {
      return { delivered, failed: filePaths.map((filePath) => ({ filePath, error: 'empty message' })) }
    }
    const chatDispatch = () =>
      createDispatch(createEvent({
        type: 'chat' as const, source: 'system',
        data: { message: { seq: 0, role: 'user' as const, content_json: [{ type: 'text', text: content }] as ContentBlock[], created_at: Date.now() } },
      }), { scope: 'agent' })
    const deliver = (agentId: string, why: string) => {
      // Not awaited: the promise resolves only when the whole LLM turn completes.
      void runtime.trigger(agentId, chatDispatch()).catch((err) => {
        console.error(`[Fleet] Owner chat turn failed (${why}):`, err)
      })
    }

    for (const filePath of filePaths) {
      try {
        const loaded = agentAt(runtime, filePath)
        if (loaded) {
          deliver(loaded.id, 'running')
          delivered.push(filePath)
          continue
        }
        if (!existsSync(filePath)) {
          failed.push({ filePath, error: 'file not found' })
          continue
        }
        // A message IS a summons: a deliberate start, so the emergency-stop
        // gate reopens (Studio's gated background start does the same).
        RuntimeGate.resume()
        let startedId: string | null = null
        try {
          startedId = (await runtime.loadAgent(filePath, { enforceReviewGate: true })).id
        } catch (err) {
          console.log(`[Fleet] Owner message: start refused for ${filePath} (${err instanceof Error ? err.message : String(err)}) — writing the message into its loop`)
        }
        if (startedId) {
          deliver(startedId, 'cold start')
          delivered.push(filePath)
          continue
        }
        // Written under the agent's lease (the review gate refuses before the
        // lease check): another runtime that runs it is its one writer, and
        // the message fails with the holder's sentence.
        const appended = await appendOwnerMessageUnderLease(runtime.agentLeaseRegistry, filePath, content)
        if (!appended.ok) {
          failed.push({ filePath, error: appended.error })
          continue
        }
        // No executor announces this row: a client that has the file open
        // shows it from this event, as it would a running agent's chat.
        const open = runtime.getAgentWorkspaceByPath(filePath)
        if (open) {
          runtime.emit('agent-event', {
            agentId: open.agentId,
            filePath: open.filePath,
            event: { type: 'trigger_message', payload: { content, triggerType: 'chat', seq: appended.seq }, timestamp: Date.now() },
          } satisfies RuntimeAgentEvent)
        }
        delivered.push(filePath)
      } catch (error) {
        failed.push({ filePath, error: error instanceof Error ? error.message : String(error) })
      }
    }
    return { delivered, failed }
  })

  server.get('/fleet/adapters', async () => adapterStatus())

  // Adapters run inside the agent that hosts them; the restart reaches that
  // agent's adapter manager.
  server.post<{ Body: { type?: unknown; filePath?: unknown } }>('/fleet/adapters/restart', async (request, reply) => {
    const type = stringParam(request.body?.type)
    if (!type) return badRequest(reply, 'type is required')
    const filePath = stringParam(request.body?.filePath)
    const loaded = filePath ? agentAt(runtime, filePath) : undefined
    const manager = loaded ? index.get(loaded.id)?.agent.adapterManager ?? null : null
    if (!manager) {
      return {
        success: false,
        error: filePath
          ? 'That agent is not running, so its channel has nothing to restart. Start the agent instead.'
          : 'No agent is open, so there is no channel to restart.',
      }
    }
    const success = await manager.restart(type)
    return { success, error: success ? undefined : `Could not restart the ${type} channel.` }
  })

  server.get<{ Querystring: { url?: string } }>('/network/peers/health', async (request) => probePeerHealth(request.query.url))

  server.get<{ Querystring: { baseUrl?: string; path?: string } }>('/network/peers/shared-file', async (request) =>
    fetchPeerSharedFile(request.query.baseUrl, request.query.path))

  // Kill: close the runtime gate first and hold it closed until the Kill is done
  // (RuntimeGate.beginKill: every start and load in between is refused; the
  // next deliberate start after it reopens the gate), mesh off (not
  // persisted), every turn aborted, sandbox workers ended, every agent
  // unloaded at once, WS connections, mesh server, tracked children, host
  // execs and later sandbox workers stopped, then the compute containers.
  // Files stay reopenable.
  // A part this daemon could not stop (not wired) or failed to stop makes
  // the answer `success: false` naming it: a partial stop never reads as a
  // full one. So does a tool call still running after its grace
  // (`stillRunning`); GET /runtime/emergency-stop says when those return.
  server.post('/runtime/emergency-stop', async () => {
    const releaseKill = RuntimeGate.beginKill()
    try {
      return await emergencyStop()
    } finally {
      releaseKill()
    }
  })

  const emergencyStop = async () => {
    console.log('[EmergencyStop] Shutting down everything...')
    const deps = gapDeps(ctx)
    const skipped: string[] = []
    const failed: string[] = []
    const step = async (name: string, run: () => unknown): Promise<void> => {
      try {
        await run()
      } catch (e) {
        failed.push(name)
        console.error(`[EmergencyStop] ${name} error:`, e)
      }
    }
    await step('mesh', () => {
      if (!mesh?.isEnabled()) return
      if (mesh.disableMesh) mesh.disableMesh()
      else skipped.push('mesh')
    })
    // Turns first, or one that waits for code would go on when the code ends.
    // Then the sandboxes, before the unloads: middleware that is running ends
    // now, and rejects what it was checking. The step below ends what started
    // since, and reports a failure.
    runtime.abortAll()
    try { deps.codeSandboxService?.destroyAll() } catch { /* tried again below */ }
    // A load already in flight when the Kill began is refused registration
    // while the Kill runs; the second pass, once those loads settle, unloads
    // any that got in. One still loading at the deadline is reported: it
    // cannot start afterwards (its start sees the Kill), and the Kill goes on.
    let listedAgents = 0
    for (let pass = 0; pass < 2; pass++) {
      if (pass > 0) {
        const loading = await runtime.settleLoads()
        if (loading.length > 0) failed.push(...loading.map((filePath) => `still loading: ${filePath}`))
      }
      const agents = runtime.listAgents()
      listedAgents += agents.length
      await Promise.all(agents.map((agent) =>
        step(`agent ${agent.id}`, () => runtime.unloadAgent(agent.id, { mode: 'immediate' }))))
    }
    const left = runtime.listAgents()
    if (left.length > 0) failed.push(...left.map((agent) => `still loaded: ${agent.id}`))
    // What the Kill button reports back ("Stopped N agents"): the ones that did stop.
    const stoppedAgents = listedAgents - failed.filter((name) => name.startsWith('agent ')).length
    await step('ws connections', () => (options.wsService as Stoppable | undefined)?.stopAll?.())
    await step('mesh server', async () => {
      if (deps.meshServer) await deps.meshServer.stop()
      else skipped.push('mesh server')
    })
    // Before the tracked children, the engine among them: it ends as stopped, not as crashed.
    await step('local models', () => withDeadline(Promise.resolve(options.routes?.localModels?.stopEngine()), 5_000))
    await step('child processes', () => killAllTracked())
    await step('host execs', () => killAllHostExecs())
    await step('sandbox workers', () => {
      if (deps.codeSandboxService) deps.codeSandboxService.destroyAll()
      else skipped.push('sandbox workers')
    })
    await step('compute', async () => {
      const compute = options.computeService
      if (!compute) return
      await compute.pendingStarts?.()
      if (compute.stopAll) await compute.stopAll()
      else skipped.push('compute containers')
    })
    // Tool calls still in flight (one that ignores its agent's stop, or made
    // by a trigger lambda) are aborted and get a moment to return.
    const stillRunning = await stopToolCalls()
    if (skipped.length === 0 && failed.length === 0) {
      if (stillRunning.length === 0) {
        console.log('[EmergencyStop] All agents stopped, mesh disabled.')
        return { success: true, stoppedAgents }
      }
      const error = stopIncompleteError(stillRunning)
      console.warn(`[EmergencyStop] All agents stopped, mesh disabled. ${error}`)
      return { success: false, error, stoppedAgents, stillRunning }
    }
    const parts = [
      skipped.length ? `not wired on this daemon, left running: ${skipped.join(', ')}` : '',
      failed.length ? `failed: ${failed.join(', ')}` : '',
      stillRunning.length ? `tool calls still running: ${stillRunning.join(', ')}` : '',
    ].filter(Boolean).join('; ')
    console.error(`[EmergencyStop] Partial stop — ${parts}`)
    return {
      success: false,
      error: `Emergency stop was partial — ${parts}.`,
      stoppedAgents,
      ...(skipped.length ? { skipped } : {}),
      ...(failed.length ? { failed } : {}),
      ...(stillRunning.length ? { stillRunning } : {}),
    }
  }

  // The tool calls the last Kill stopped that have not returned yet: an
  // incomplete stop is complete once this is empty.
  server.get('/runtime/emergency-stop', async () => ({ stillRunning: stoppedToolCallsRunning() }))
}
