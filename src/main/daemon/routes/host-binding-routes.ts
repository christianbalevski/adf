// The owner's switch per host stream binding (services/host-binding-grants.ts).
//
//   GET /host-bindings?agent=&environment=true
//                               every declared binding that runs a program on
//                               this computer: running agents, open documents
//                               and .adf files in tracked folders; the files
//                               that could not be read are named (unchecked)
//   PUT /host-bindings          switch one on or off (body: HostBindingChange)
//
// Owner only, by the daemon's token like the compute routes. Switching on
// names the `revision` of the content the owner saw, so a binding that
// changed since is refused (409) instead of allowed unseen. An `agent` that
// more than one file answers to is refused with the files (409).

import { createHmac, randomBytes } from 'node:crypto'
import { basename, isAbsolute } from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { AgentConfig } from '../../../shared/types/adf-v02.types'
import type { HostBindingChange, HostBindingList, HostBindingRow, UncheckedAgentFile } from '../../../shared/types/host-bindings.types'
import { hostBindingEnvironment, listHostBindings, pinHostBinding, resolveStreamWs } from '../../../shared/utils/host-stream-bindings'
import { cleanText } from '../../../shared/utils/review-text'
import { hostBindingContext } from '../../services/host-binding-files'
import { HostBindingGrants } from '../../services/host-binding-grants'
import { listAdfFilesCached } from '../../utils/adf-file-scan'
import { canonicalizePath } from '../../utils/tracked-paths'
import { maxDepthOf, peekBootStatusCachedAsync, storedDirs } from '../tracked-dirs'
import type { DaemonRouteContext } from './index'
import { badRequest, notFound, serverError, stringParam, unavailable } from './route-helpers'

interface AgentFile {
  config: AgentConfig
  filePath: string
}

/** Per process: a revision says nothing about the environment values it covers. */
const REVISION_KEY = randomBytes(32)
/** Of one binding in one file: a copy of the file has the same id and content, but not the same path. */
const revisionOf = (filePath: string, agentId: string, bindingId: string, content: string): string =>
  createHmac('sha256', REVISION_KEY).update(JSON.stringify([canonicalizePath(filePath), agentId, bindingId, content])).digest('hex').slice(0, 16)

export function registerHostBindingRoutes(server: FastifyInstance, ctx: DaemonRouteContext): void {
  const { runtime } = ctx
  const settings = ctx.options.settingsStore
  if (settings) {
    const grants = HostBindingGrants.for(settings)
    const onMoved = ({ oldFilePath, filePath }: { oldFilePath: string; filePath: string }) => grants.moved(oldFilePath, filePath)
    runtime.on('agent-path-changed', onMoved)
    runtime.on('agent-file-renamed', onMoved)
    server.addHook('onClose', async () => {
      runtime.off('agent-path-changed', onMoved)
      runtime.off('agent-file-renamed', onMoved)
    })
  }

  /** Every agent file here: loaded agents and open documents as they are now, the others as saved. */
  const allAgents = async (): Promise<{ agents: AgentFile[]; unchecked: UncheckedAgentFile[] }> => {
    const files = new Map<string, AgentFile>()
    const unchecked: UncheckedAgentFile[] = []
    for (const a of runtime.listLiveAgents()) files.set(canonicalizePath(a.filePath), { config: a.getConfig?.() ?? a.workspace.getAgentConfig(), filePath: a.filePath })
    const saved = [
      // A document that waits for its password has no config yet; its file does.
      ...runtime.listOpenDocuments().filter(d => {
        if (!d.needsPassword && !files.has(canonicalizePath(d.filePath))) files.set(canonicalizePath(d.filePath), { config: runtime.getAgentConfig(d.agentId).config, filePath: d.filePath })
        return d.needsPassword
      }).map(d => d.filePath),
    ]
    for (const root of settings ? storedDirs(settings) : []) saved.push(...await listAdfFilesCached(root, maxDepthOf(settings!)))
    const seen = new Set(files.keys())
    for (const filePath of saved) {
      const canonical = canonicalizePath(filePath)
      if (seen.has(canonical)) continue
      seen.add(canonical)
      const { config, error } = await peekBootStatusCachedAsync(filePath)
      if (config && typeof config.id === 'string' && config.id && typeof config.name === 'string') files.set(canonical, { config, filePath })
      else unchecked.push({ filePath, reason: error ?? 'The file holds no agent config.' })
    }
    return { agents: [...files.values()], unchecked }
  }

  const rowsOf = (agent: AgentFile, grants: HostBindingGrants, withEnvironment = false): Array<{ row: HostBindingRow; content: string | null }> => {
    const { config, filePath } = agent
    const who = { agentId: config.id, filePath }
    const live = grants.running(who)
    const context = live?.context ?? hostBindingContext(who, id => resolveStreamWs(id, null, config.ws_connections))
    const listed = listHostBindings(config, context)
    grants.keepOnly(who, listed.map(b => b.id))
    const states = new Map((live?.bindings() ?? []).map(b => [b.declaration_id ?? '', b]))
    return listed.map(({ id, request, details }) => {
      const pinned = pinHostBinding(request, context)
      const content = 'content' in pinned ? pinned.content : null
      const state = content === null ? 'off' : grants.state(who, id, content)
      const running = states.get(id)
      const requested = config.stream_bind?.host_process_bind === true
      const status = !live ? 'agent_stopped' : !running ? 'ended' : running.status === 'pending' ? 'waiting' : 'running'
      const reason = 'error' in pinned ? pinned.error
        : !requested ? 'The agent’s stream_bind.host_process_bind is off, so this binding cannot start.'
          : status === 'waiting' ? running?.last_error
            : undefined
      return {
        content,
        row: {
          agentId: config.id, agentName: config.name, filePath, bindingId: id,
          allowed: state === 'on', changed: state === 'changed', requested, status,
          ...(reason ? { reason } : {}),
          details,
          ...(withEnvironment ? { environment: hostBindingEnvironment(request) } : {}),
          revision: content === null ? null : revisionOf(filePath, config.id, id, content),
        },
      }
    })
  }

  server.get<{ Querystring: { agent?: string; environment?: string } }>('/host-bindings', async (request, reply) => {
    if (!settings) return unavailable(reply, 'Settings store is not configured.')
    const grants = HostBindingGrants.for(settings)
    const wanted = stringParam(request.query.agent)
    const all = await allAgents()
    let { agents, unchecked } = all
    if (wanted) {
      // A full path names one file. An id or a name can be claimed by another file: never guess.
      const path = isAbsolute(wanted) ? canonicalizePath(wanted) : null
      agents = agents.filter(a => (path ? canonicalizePath(a.filePath) === path : a.config.id === wanted || a.config.name === wanted))
      unchecked = unchecked.filter(u => (path ? canonicalizePath(u.filePath) === path : basename(u.filePath, '.adf') === wanted))
      if (agents.length + unchecked.length === 0) return notFound(reply, `Unknown agent "${wanted}"`)
      if (agents.length + unchecked.length > 1) {
        return reply.code(409).send({
          error: [
            `More than one agent file answers to "${cleanText(wanted)}". Name the file with its full path:`,
            ...agents.map(a => `  ${cleanText(a.filePath)} (${cleanText(a.config.name)}, id ${cleanText(a.config.id)})`),
            ...unchecked.map(u => `  ${cleanText(u.filePath)} (could not be checked)`),
          ].join('\n'),
          code: 'ambiguous_agent',
        })
      }
    }
    return {
      bindings: agents.flatMap(a => rowsOf(a, grants, request.query.environment === 'true').map(r => r.row)),
      unchecked,
    } satisfies HostBindingList
  })

  server.put<{ Body: Partial<HostBindingChange> | undefined }>('/host-bindings', async (request, reply) => {
    if (!settings?.set) return unavailable(reply, 'Settings store is not configured.')
    const { agentId, filePath, bindingId, allowed, revision } = request.body ?? {}
    if (!stringParam(agentId) || !stringParam(filePath) || typeof bindingId !== 'string' || typeof allowed !== 'boolean') {
      return badRequest(reply, 'agentId, filePath, bindingId and allowed are required')
    }
    const grants = HostBindingGrants.for(settings)
    const who = { agentId: agentId!, filePath: filePath! }
    try {
      if (!allowed) {
        // Also for a binding that is gone from the file: off is always possible.
        grants.revoke(who, bindingId)
        console.log(`[HostBindings] Off: ${JSON.stringify(bindingId)} of agent ${agentId}`)
      }
      const agent = (await allAgents()).agents.find(a => a.config.id === agentId && canonicalizePath(a.filePath) === canonicalizePath(filePath!))
      const found = agent && rowsOf(agent, grants).find(r => r.row.bindingId === bindingId)
      if (!allowed) return { binding: found?.row ?? null }
      if (!agent || !found) return notFound(reply, 'This agent has no such host binding.')
      if (found.content === null) return reply.code(409).send({ error: found.row.reason, code: 'not_checkable' })
      if (!revision) return badRequest(reply, 'revision is required to switch a host binding on')
      if (revision !== found.row.revision) {
        return reply.code(409).send({ error: 'The binding changed since it was shown. Look at it again, then switch it on.', code: 'binding_changed', binding: found.row })
      }
      grants.allow({ agentId: agent.config.id, filePath: agent.filePath }, bindingId, found.content)
      console.log(`[HostBindings] On: ${JSON.stringify(bindingId)} of agent ${agentId}`)
      return { binding: rowsOf(agent, grants).find(r => r.row.bindingId === bindingId)?.row ?? null }
    } catch (err) {
      return serverError(reply, err)
    }
  })
}
