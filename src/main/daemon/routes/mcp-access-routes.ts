// Which agent may use which MCP server of the runtime's settings, and with
// which variables of its own (services/mcp-access-grants.ts).
//
//   GET /mcp-access?agent=      every server of the settings that an
//                               agent lists: running agents, open documents
//                               and .adf files in tracked folders; the files
//                               that could not be read are named (unchecked)
//   PUT /mcp-access             allow or revoke one (body: McpAccessChange)
//
// Owner only, by the daemon's token like /host-bindings. Allowing names the
// `revision` of what the owner saw, so what changed since is
// refused (409) instead of allowed unseen.

import { createHmac, randomBytes } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { McpAccessChange, McpAccessList, McpAccessRow } from '../../../shared/types/mcp-access.types'
import { accessState, agentServerUses, existingAgents, hasVariables, lockedReason, type AgentServerUse } from '../../services/mcp-access'
import { McpAccessGrants } from '../../services/mcp-access-grants'
import { AgentReviews } from '../../services/agent-review'
import { canonicalizePath } from '../../utils/tracked-paths'
import { identityOf } from '../mcp-access-owner'
import { agentFileLister, pickAgentFiles, reasonOf, type AgentFile } from './agent-files'
import type { DaemonRouteContext } from './index'
import { badRequest, notFound, serverError, stringParam, unavailable } from './route-helpers'

/** Per process: a revision says nothing about the values it covers. */
const REVISION_KEY = randomBytes(32)
const revisionOf = (row: Pick<McpAccessRow, 'agentId' | 'serverName' | 'details'>, filePath: string, use: AgentServerUse): string =>
  createHmac('sha256', REVISION_KEY).update(JSON.stringify([canonicalizePath(filePath), row.agentId, row.serverName, use.content, use.covers, row.details])).digest('hex').slice(0, 16)

export function registerMcpAccessRoutes(server: FastifyInstance, ctx: DaemonRouteContext): void {
  const { runtime } = ctx
  const settings = ctx.options.settingsStore
  const allAgents = agentFileLister(ctx)

  const usesOf = ({ config, filePath }: AgentFile): AgentServerUse[] =>
    agentServerUses(config, { registrations: settings?.get('mcpServers'), compute: settings?.get('compute'), network: runtime.networks.get(config.id) }, identityOf(runtime, filePath))
  const whoIs = ({ config, filePath }: AgentFile) => ({ agentId: config.id, filePath })
  const rowsOf = (agent: AgentFile, grants: McpAccessGrants): Array<{ row: McpAccessRow; use: AgentServerUse }> => usesOf(agent).map((use) => {
    const { config, filePath } = agent
    const open = !!runtime.getAgentWorkspaceByPath?.(filePath)
    const base = { agentId: config.id, agentName: config.name, filePath, serverName: use.server, details: use.details }
    const reason = lockedReason(use, open)
    return {
      use,
      row: {
        ...base,
        state: accessState(use, grants, whoIs(agent)),
        hasVariables: hasVariables(use),
        ...(reason ? { reason } : {}),
        revision: reason ? null : revisionOf(base, filePath, use),
      },
    }
  })

  /**
   * The agents accepted before approvals existed keep the servers they use
   * without variables of their own. Gone through once, all together; the ones
   * whose identity is not readable then, again after an unlock or at the next start.
   */
  let settling: Promise<void> | null = null
  const settled = (grants: McpAccessGrants): Promise<void> => settling ??= (async () => {
    const pending = grants.pending()
    if (!pending.length) return
    const { agents, unchecked } = await allAgents()
    for (const { filePath, reason } of unchecked) console.warn(`[McpAccess] Not gone through, so its servers wait: ${filePath}: ${reason}`)
    const { existing, undecided } = existingAgents(agents, pending, new AgentReviews(settings), unchecked.length > 0)
    for (const agent of existing) {
      try {
        for (const use of usesOf(agent)) {
          if (use.needed && !hasVariables(use) && grants.state(whoIs(agent), use) === 'off') grants.allow(whoIs(agent), use)
        }
      } catch (err) {
        console.error(`[McpAccess] ${agent.filePath}: ${reasonOf(err)}`)
      }
    }
    if (undecided.length) console.warn(`[McpAccess] ${undecided.length} accepted agents cannot be told apart now; their servers wait until the owner identity is unlocked or the daemon starts again.`)
    grants.settle(undecided)
  })().catch((err: unknown) => {
    settling = null
    console.error('[McpAccess] The agent files could not be gone through:', reasonOf(err))
  })

  if (settings) {
    const grants = McpAccessGrants.for(settings)
    const onMoved = ({ oldFilePath, filePath }: { oldFilePath: string; filePath: string }) => grants.moved(oldFilePath, filePath)
    runtime.on('agent-path-changed', onMoved)
    runtime.on('agent-file-renamed', onMoved)
    server.addHook('onClose', async () => {
      runtime.off('agent-path-changed', onMoved)
      runtime.off('agent-file-renamed', onMoved)
    })
    server.addHook('onListen', () => { void settled(grants) })
    ctx.options.identity?.onReady(() => {
      const before = settling
      if (before) void before.then(() => { settling = null; return settled(grants) })
    })
  }

  server.get<{ Querystring: { agent?: string } }>('/mcp-access', async (request, reply) => {
    if (!settings) return unavailable(reply, 'Settings store is not configured.')
    const wanted = stringParam(request.query.agent)
    const picked = pickAgentFiles(await allAgents(wanted && isAbsolute(wanted) ? wanted : undefined), wanted)
    if ('error' in picked) return reply.code(picked.status).send({ error: picked.error, ...(picked.code ? { code: picked.code } : {}) })
    const grants = McpAccessGrants.for(settings)
    await settled(grants)
    const list: McpAccessList = { servers: [], unchecked: [...picked.unchecked] }
    for (const agent of picked.agents) {
      try {
        list.servers.push(...rowsOf(agent, grants).map(r => r.row))
      } catch (err) {
        list.unchecked.push({ filePath: agent.filePath, reason: reasonOf(err) })
      }
    }
    return list
  })

  server.put<{ Body: Partial<McpAccessChange> | undefined }>('/mcp-access', async (request, reply) => {
    if (!settings?.set) return unavailable(reply, 'Settings store is not configured.')
    const { agentId, filePath, serverName, allowed, revision } = request.body ?? {}
    if (!stringParam(agentId) || !stringParam(filePath) || !stringParam(serverName) || typeof allowed !== 'boolean') {
      return badRequest(reply, 'agentId, filePath, serverName and allowed are required')
    }
    const grants = McpAccessGrants.for(settings)
    const find = async (): Promise<{ agent: AgentFile; found: ReturnType<typeof rowsOf>[number] | undefined } | null> => {
      const agent = (await allAgents(filePath)).agents.find(a => a.config.id === agentId && canonicalizePath(a.filePath) === canonicalizePath(filePath!))
      return agent ? { agent, found: rowsOf(agent, grants).find(r => r.row.serverName === serverName) } : null
    }
    try {
      await settled(grants)
      if (!allowed) {
        // Also for a server that is gone from the file: off is always possible.
        grants.revoke({ agentId: agentId!, filePath: filePath! }, serverName!)
        console.log(`[McpAccess] Off: ${JSON.stringify(serverName)} for agent ${agentId}`)
        return { server: (await find().catch(() => null))?.found?.row ?? null }
      }
      const target = await find()
      if (!target?.found) return notFound(reply, 'This agent does not use a server of the settings by that name.')
      const { agent, found } = target
      if (found.row.revision && (found.row.state === 'allowed' || found.row.state === 'not_needed')) {
        // Nothing to change. A server that still waits, from before a change of the settings, starts; one that runs is not restarted.
        const waits = !!runtime.getAgentWorkspaceByPath?.(agent.filePath)
          && runtime.getAgentMcpDiagnostics(agent.config.id).states.some(s => s.name === serverName && s.status === 'needs_approval')
        if (waits) grants.tell(whoIs(agent), found.use.server, true)
        return { server: found.row }
      }
      if (found.row.revision === null) return reply.code(409).send({ error: found.row.reason, code: 'not_checkable' })
      if (!revision) return badRequest(reply, 'revision is required to allow a server')
      if (revision !== found.row.revision) {
        return reply.code(409).send({ error: 'This changed since it was shown. Look at it again, then allow it.', code: 'access_changed', server: found.row })
      }
      grants.allow(whoIs(agent), found.use)
      console.log(`[McpAccess] Allowed: ${JSON.stringify(serverName)} for agent ${agentId}`)
      return { server: { ...found.row, state: accessState(found.use, grants, whoIs(agent)) } satisfies McpAccessRow }
    } catch (err) {
      return serverError(reply, err)
    }
  })
}
