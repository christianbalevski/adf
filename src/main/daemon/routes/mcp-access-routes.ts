// Which agent may use which MCP server of the runtime's settings, and with
// which variables of its own (services/mcp-access-grants.ts).
//
//   GET /mcp-access?agent=      every local server of the settings that an
//                               agent lists: running agents, open documents
//                               and .adf files in tracked folders; the files
//                               that could not be read are named (unchecked)
//   PUT /mcp-access             allow or revoke one (body: McpAccessChange)
//
// Owner only, by the daemon's token like /host-bindings. Allowing names the
// `revision` of what the owner saw, so variables that changed since are
// refused (409) instead of allowed unseen.

import { createHmac, randomBytes } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { McpAccessChange, McpAccessList, McpAccessRow } from '../../../shared/types/mcp-access.types'
import { adoptExisting, agentServerUses, hasVariables } from '../../services/mcp-access'
import { McpAccessGrants } from '../../services/mcp-access-grants'
import { AgentReviews } from '../../services/agent-review'
import { canonicalizePath } from '../../utils/tracked-paths'
import { identityOf } from '../mcp-access-owner'
import { agentFileLister, pickAgentFiles, reasonOf, type AgentFile } from './agent-files'
import type { DaemonRouteContext } from './index'
import { badRequest, notFound, serverError, stringParam, unavailable } from './route-helpers'

/** Per process: a revision says nothing about the values it covers. */
const REVISION_KEY = randomBytes(32)
const revisionOf = (row: Pick<McpAccessRow, 'agentId' | 'server' | 'details'>, filePath: string, content: string): string =>
  createHmac('sha256', REVISION_KEY).update(JSON.stringify([canonicalizePath(filePath), row.agentId, row.server, content, row.details])).digest('hex').slice(0, 16)

export function registerMcpAccessRoutes(server: FastifyInstance, ctx: DaemonRouteContext): void {
  const { runtime } = ctx
  const settings = ctx.options.settingsStore
  const allAgents = agentFileLister(ctx)

  const rowsOf = ({ config, filePath }: AgentFile, grants: McpAccessGrants): Array<{ row: McpAccessRow; content: string }> => {
    const who = { agentId: config.id, filePath }
    const uses = agentServerUses(config, settings?.get('mcpServers'), settings?.get('compute'), identityOf(runtime, filePath), runtime.networks.get(config.id))
    adoptExisting(grants, who, () => new AgentReviews(settings).covers(config, filePath), () => uses)
    return uses.map((use) => {
      const base = { agentId: config.id, agentName: config.name, filePath, server: use.server, details: use.details }
      // What cannot be read cannot be compared: the last answer of the owner stands, for the list.
      const state = grants.state(who, use.server, use.content)
      const locked = use.unreadable.length > 0
      return {
        content: use.content,
        row: {
          ...base,
          state: locked && state === 'changed' ? 'allowed' : state,
          needed: use.needed,
          hasVariables: hasVariables(use),
          ...(locked ? { reason: `Its stored variables (${use.unreadable.join(', ')}) cannot be read now. Open or start the agent to compare them.` } : {}),
          revision: locked ? null : revisionOf(base, filePath, use.content),
        },
      }
    })
  }

  if (settings) {
    const grants = McpAccessGrants.for(settings)
    const onMoved = ({ oldFilePath, filePath }: { oldFilePath: string; filePath: string }) => grants.moved(oldFilePath, filePath)
    runtime.on('agent-path-changed', onMoved)
    runtime.on('agent-file-renamed', onMoved)
    server.addHook('onClose', async () => {
      runtime.off('agent-path-changed', onMoved)
      runtime.off('agent-file-renamed', onMoved)
    })
    // Settle the agents that were there before this setting now, not when each one is next started.
    server.addHook('onListen', () => {
      void allAgents().then(({ agents }) => {
        for (const agent of agents) if (grants.isPending(agent.config.id)) rowsOf(agent, grants)
      }).catch((err: unknown) => console.error('[McpAccess] The agent files could not be gone through:', reasonOf(err)))
    })
  }

  server.get<{ Querystring: { agent?: string } }>('/mcp-access', async (request, reply) => {
    if (!settings) return unavailable(reply, 'Settings store is not configured.')
    const wanted = stringParam(request.query.agent)
    const picked = pickAgentFiles(await allAgents(wanted && isAbsolute(wanted) ? wanted : undefined), wanted)
    if ('error' in picked) return reply.code(picked.status).send({ error: picked.error, ...(picked.code ? { code: picked.code } : {}) })
    const grants = McpAccessGrants.for(settings)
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
    const { agentId, filePath, server: name, allowed, revision } = request.body ?? {}
    if (!stringParam(agentId) || !stringParam(filePath) || !stringParam(name) || typeof allowed !== 'boolean') {
      return badRequest(reply, 'agentId, filePath, server and allowed are required')
    }
    const grants = McpAccessGrants.for(settings)
    const find = async (): Promise<{ agent: AgentFile; found: ReturnType<typeof rowsOf>[number] | undefined } | null> => {
      const agent = (await allAgents(filePath)).agents.find(a => a.config.id === agentId && canonicalizePath(a.filePath) === canonicalizePath(filePath!))
      return agent ? { agent, found: rowsOf(agent, grants).find(r => r.row.server === name) } : null
    }
    try {
      if (!allowed) {
        // Also for a server that is gone from the file: off is always possible.
        grants.revoke({ agentId: agentId!, filePath: filePath! }, name!)
        console.log(`[McpAccess] Off: ${JSON.stringify(name)} for agent ${agentId}`)
        return { server: (await find().catch(() => null))?.found?.row ?? null }
      }
      const target = await find()
      if (!target?.found) return notFound(reply, 'This agent does not use a server of the settings by that name.')
      const { agent, found } = target
      if (found.row.revision === null) return reply.code(409).send({ error: found.row.reason, code: 'not_checkable' })
      if (!revision) return badRequest(reply, 'revision is required to allow a server')
      if (revision !== found.row.revision) {
        return reply.code(409).send({ error: 'This changed since it was shown. Look at it again, then allow it.', code: 'access_changed', server: found.row })
      }
      grants.allow({ agentId: agent.config.id, filePath: agent.filePath }, name!, found.content)
      console.log(`[McpAccess] Allowed: ${JSON.stringify(name)} for agent ${agentId}`)
      return { server: { ...found.row, state: 'allowed' } satisfies McpAccessRow }
    } catch (err) {
      return serverError(reply, err)
    }
  })
}
