// File-level operations, raw file transfers and the tracked-folder watcher
// (design daemon-backend.md §6, §9.3; tracker W1-E):
//
//   GET    /files/agent                path → id rule: { agentId, loaded, tracked, … }
//   GET    /files/agents-folder        where new and accepted agents go
//   DELETE /files                      delete an agent file (stops it first)
//   POST   /files/rename               rename (deferred while the agent runs)
//   POST   /files/clone                clone with selected tables + clone-fixup
//   POST   /files/relocate             accept-relocate into the agents folder
//   POST   /files/save-as              shareable copy to another path on this host
//   GET    /files/snapshot             snapshot bytes: share (identity-free, with or without history) or export (local proof)
//   POST   /files/import               octet-stream upload of an .adf into a tracked folder
//   GET    /agents/:id/export          consistent snapshot of an agent's file (SQLite backup API; local proof)
//   GET    /agents/:id/files/meta      internal file metadata, no content
//   GET    /agents/:id/files/raw       internal file bytes (octet-stream, optional size cap)
//   PUT    /agents/:id/files/raw       internal file upload (octet-stream, own body limit)
//   GET    /fs/browse                  daemon-side folder picker (folders and .adf files only)
//   GET    /tracked-dirs/tree          a tracked folder's tree (Studio's TRACKED_DIRS_SCAN)
//   …      /files/agent/*              path-addressed agent ops for files that are not loaded
//
// The tracked-folder watcher (dir-watcher.ts) is the push source for
// `tracked_dirs` and `file_renamed`. The composition root passes one in
// DaemonRouteDeps.trackedDirWatcher to watch and autostart; without it these
// routes still raise their pushes on a watcher that does not watch.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { AdfWorkspace } from '../../adf/adf-workspace'
import { currentResourceWriter, existsAlready, fileRevision, fileRevisionKey, observeRevision, parseBaseRevision, staleRevision, staleRevisionMessage, runAsApiWrite } from '../../runtime/resource-revisions'
import { runAsRequestWrite } from './client-routes'
import { AGENT_LEASED_CODE } from '../../runtime/agent-lease'
import { RuntimeLoopError, RuntimeReviewRequiredError, type RuntimeAgentFileRenamedEvent, type RuntimeAgentPathChangedEvent } from '../../runtime/runtime-service'
import { TrackedDirWatcher } from '../dir-watcher'
import { AgentFileOps, FileOpError, browse, readCapped, resolveAgentsFolder, snapshotToTemp, streamSnapshot, type SnapshotMode } from '../file-ops'
import { PathAgentOps } from '../path-agent-ops'
import { forgetTrackedFile, scanTrackedTree, TrackedDirError, type TrackedDirsSettings } from '../tracked-dirs'
import type { DaemonRouteContext } from './index'
import { resolveAgentWorkspace } from './agent-resolver'
import { requireLocalCaller } from '../identity-routes'
import { requireLocalProof } from './identity-import-routes'
import type { ShareContents } from '../../../shared/types/ipc.types'
import { shareLineageSigner, type SignShareLineage } from '../../adf/share-lineage'
import { ShareOmitError } from '../../adf/share-tables'
import { parseShareOmit } from '../../../shared/utils/share-tables'
import { serverError } from './route-helpers'
import { AdfSchemaAlteredError } from '../../adf/schema-guard'

const MIB = 1024 * 1024
const EXPORT_WHAT = 'A full export of an agent file (its identity and keys) can be downloaded'
const EXPORT_PROOF_REFUSAL = 'A full export of an agent file carries its identity and keys, so it is given only to the daemon\'s own machine: this request lacks the local proof (X-ADF-Local-Proof, the daemon-local-proof file next to the daemon settings). The token alone gets the shareable copy (mode share).'
/** PUT /agents/:id/files/raw default cap (ADF_DAEMON_RAW_BODY_LIMIT_MB overrides). */
export const RAW_FILE_BODY_LIMIT = 64 * MIB
/** POST /files/import default cap (ADF_DAEMON_IMPORT_BODY_LIMIT_MB overrides). */
export const IMPORT_BODY_LIMIT = 1024 * MIB

/** Routes that take an application/octet-stream body as a stream. */
const STREAM_ROUTES = new Set(['/agents/:id/files/raw', '/files/import', '/templates/:id/files/raw'])

/** Extensions Studio's file viewer reads as text (DOC_READ_INTERNAL_FILE). */
const TEXT_EXTENSIONS = new Set(['md', 'txt', 'json', 'js', 'ts', 'py', 'html', 'css', 'csv', 'xml', 'yaml', 'yml', 'toml', 'sh', 'bat', 'log', 'sql', 'env', 'cfg', 'ini', 'jsx', 'tsx'])

function limitFromEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name])
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw * MIB) : fallback
}

const NO_SETTINGS: TrackedDirsSettings = { get: () => undefined }

export function registerFileRoutes(server: FastifyInstance, ctx: DaemonRouteContext): void {
  const runtime = ctx.runtime
  const settings = ctx.options.settingsStore
  const watcher = ctx.options.routes?.trackedDirWatcher ?? new TrackedDirWatcher({
    runtime,
    settings: settings ?? NO_SETTINGS,
    onTrackedDirectoriesChanged: ctx.options.onTrackedDirectoriesChanged,
    watch: false,
  })
  const files = new AgentFileOps({ runtime, settings, identity: ctx.options.identity, events: watcher })
  const pathOps = new PathAgentOps(runtime, files, settings)
  const rawLimit = ctx.options.routes?.rawFileBodyLimit ?? limitFromEnv('ADF_DAEMON_RAW_BODY_LIMIT_MB', RAW_FILE_BODY_LIMIT)
  const importLimit = ctx.options.routes?.importBodyLimit ?? limitFromEnv('ADF_DAEMON_IMPORT_BODY_LIMIT_MB', IMPORT_BODY_LIMIT)

  // A running agent's deferred rename is applied once it stops.
  // RuntimeService renames files (a running agent's deferred rename when it
  // stops; the file following the agent's name) and re-keys moved ones
  // (W1-A): both feed the file_renamed push, and the watcher must not
  // autostart the moved file.
  const onFileMoved = (event: RuntimeAgentFileRenamedEvent | RuntimeAgentPathChangedEvent) => {
    forgetTrackedFile(event.oldFilePath)
    watcher.notifyRenamed(event.oldFilePath, event.filePath)
    watcher.notifyPathChanged(event.filePath)
  }
  runtime.on('agent-file-renamed', onFileMoved)
  runtime.on('agent-path-changed', onFileMoved)
  server.addHook('onReady', async () => {
    if (settings) watcher.start()
  })
  server.addHook('onClose', async () => {
    runtime.off('agent-file-renamed', onFileMoved)
    runtime.off('agent-path-changed', onFileMoved)
    await watcher.close()
  })
  // Other routes change the tracked list too (POST /agents/create tracks the
  // new agent's folder, POST/DELETE /tracked-dirs): re-sync after every write
  // so the watcher follows and a newly tracked folder is pushed. A no-op
  // when the list did not change.
  server.addHook('onResponse', (request, _reply, done) => {
    if (settings && request.method !== 'GET' && request.method !== 'HEAD') {
      // POST/DELETE /tracked-dirs tell the daemon themselves (onTrackedDirectoriesChanged).
      // A settings write that adds a tracked folder only re-syncs the watcher, as
      // Studio's SETTINGS_SET restarts its watcher without a TRACKED_DIRS_CHANGED.
      const url = request.routeOptions.url ?? ''
      const announce = !url.startsWith('/tracked-dirs') && !url.startsWith('/settings')
      try { watcher.sync({ announce }) } catch (err) { console.warn('[FileRoutes] Tracked-folder re-sync failed:', err) }
    }
    done()
  })

  // Octet-stream bodies reach the streaming routes as the raw request stream
  // (each enforces its own byte limit); every other route refuses them.
  if (!server.hasContentTypeParser('application/octet-stream')) {
    server.addContentTypeParser('application/octet-stream', (request, payload, done) => {
      if (!STREAM_ROUTES.has(request.routeOptions.url ?? '')) {
        const err = Object.assign(new Error('Unsupported Media Type: application/octet-stream'), { statusCode: 415 })
        done(err, undefined)
        return
      }
      done(null, payload)
    })
  }

  const fail = (reply: FastifyReply, err: unknown, request?: FastifyRequest) => {
    // An upload refused past its limit was left unread: close the connection once the answer is out.
    if (request && err instanceof FileOpError && err.statusCode === 413) closeAfterResponse(request, reply)
    return sendError(reply, err)
  }

  // --- Path → id, agents folder ------------------------------------------------

  server.get<{ Querystring: { path?: string } }>('/files/agent', async (request, reply) => {
    try { return await files.describe(request.query.path) } catch (err) { return fail(reply, err) }
  })

  server.get('/files/agents-folder', async (_request, reply) => {
    try {
      const folder = await resolveAgentsFolder(settings)
      let exists = false
      try { exists = (await stat(folder.path)).isDirectory() } catch { exists = false }
      return { ...folder, exists }
    } catch (err) {
      return fail(reply, err)
    }
  })

  // --- File-level operations -----------------------------------------------------

  server.delete<{ Querystring: { path?: string } }>('/files', async (request, reply) => {
    try { return await files.delete(request.query.path) } catch (err) { return fail(reply, err) }
  })

  server.post<{ Body: { path?: unknown; newName?: unknown } | undefined }>('/files/rename', async (request, reply) => {
    const header = request.headers['x-adf-client-session']
    const origin = Array.isArray(header) ? header[0] : header
    try { return await files.rename(request.body?.path, request.body?.newName, origin ? { origin } : {}) } catch (err) { return fail(reply, err) }
  })

  server.post<{ Body: { path?: unknown; selectedTables?: unknown } | undefined }>('/files/clone', async (request, reply) => {
    try {
      return reply.code(201).send(await files.clone(request.body?.path, request.body?.selectedTables))
    } catch (err) {
      return fail(reply, err)
    }
  })

  server.post<{ Body: { path?: unknown } | undefined }>('/files/relocate', async (request, reply) => {
    try { return await files.relocate(request.body?.path) } catch (err) { return fail(reply, err) }
  })

  const signLineage = shareLineageSigner(ctx.options.identity?.service)

  // Studio's "Save a copy…": the identity-free share snapshot only. A full
  // copy on this host would be a twin of the agent (same config.id and DID).
  server.post<{ Body: { path?: unknown; destPath?: unknown; mode?: unknown; contents?: unknown; lineage?: unknown; omit?: unknown; overwrite?: unknown } | undefined }>('/files/save-as', async (request, reply) => {
    const body = request.body ?? {}
    if (body.mode !== undefined && body.mode !== 'share') {
      return reply.code(400).send({ error: 'save-as writes the shareable copy only (mode share); download a full copy with GET /agents/{id}/export', code: 'export_not_supported' })
    }
    if (body.overwrite !== undefined && typeof body.overwrite !== 'boolean') return badRequest(reply, 'overwrite must be a boolean')
    const contents = parseShareContents(body.contents)
    if (!contents) return badRequest(reply, SHARE_CONTENTS_REFUSAL)
    if (body.lineage !== undefined && typeof body.lineage !== 'boolean') return badRequest(reply, 'lineage must be a boolean')
    const omit = parseShareOmit(body.omit)
    if (!omit) return badRequest(reply, SHARE_OMIT_REFUSAL)
    try {
      return await files.saveAs(body.path, body.destPath, body.overwrite === true, contents, body.lineage ? signLineage : undefined, omit)
    } catch (err) {
      return fail(reply, err)
    }
  })

  // A full export holds the agent's identity (and, for a legacy agent, its
  // plain signing key and credential values): the daemon's own machine only,
  // with this run's local proof, as the stored-value reveal routes. The token
  // alone gets the identity-free share copy. Plain secrets are left out
  // unless the caller asks for them (includeSecrets=true).
  const exportAllowed = (request: FastifyRequest, reply: FastifyReply): boolean =>
    requireLocalCaller(request, reply, ctx.localAccess, EXPORT_WHAT)
    && requireLocalProof(request, reply, ctx.localAccess.localProof ?? null, EXPORT_PROOF_REFUSAL)

  server.get<{ Querystring: { path?: string; mode?: string; contents?: string; lineage?: string; omit?: string; includeSecrets?: string } }>('/files/snapshot', async (request, reply) => {
    const mode = parseMode(request.query.mode, 'share')
    if (!mode) return badRequest(reply, 'mode must be share or export')
    const contents = parseShareContents(request.query.contents)
    if (!contents) return badRequest(reply, SHARE_CONTENTS_REFUSAL)
    if (request.query.contents && mode !== 'share') return badRequest(reply, 'contents applies to mode share only')
    const lineage = parseBool(request.query.lineage)
    if (lineage === null) return badRequest(reply, 'lineage must be true or false')
    if (lineage && mode !== 'share') return badRequest(reply, 'lineage applies to mode share only')
    const omit = parseShareOmit(parseJson(request.query.omit))
    if (!omit) return badRequest(reply, SHARE_OMIT_REFUSAL)
    if (omit.length > 0 && mode !== 'share') return badRequest(reply, 'omit applies to mode share only')
    const includeSecrets = parseBool(request.query.includeSecrets)
    if (includeSecrets === null) return badRequest(reply, 'includeSecrets must be true or false')
    if (includeSecrets && mode !== 'export') return badRequest(reply, 'includeSecrets applies to mode export only')
    if (mode === 'export' && !exportAllowed(request, reply)) return reply
    try {
      const filePath = await files.adfPath(request.query.path)
      return await sendSnapshot(reply, filePath, mode, { includeSecrets, contents, signLineage: lineage ? signLineage : undefined, omit })
    } catch (err) {
      return fail(reply, err)
    }
  })

  server.get<{ Params: { id: string }; Querystring: { includeSecrets?: string } }>('/agents/:id/export', async (request, reply) => {
    const includeSecrets = parseBool(request.query.includeSecrets)
    if (includeSecrets === null) return badRequest(reply, 'includeSecrets must be true or false')
    if (!exportAllowed(request, reply)) return reply
    try {
      return await sendSnapshot(reply, await files.resolveAgentFile(request.params.id), 'export', { includeSecrets })
    } catch (err) {
      return fail(reply, err)
    }
  })

  server.post<{ Querystring: { directory?: string; name?: string; unique?: string } }>('/files/import', async (request, reply) => {
    const unique = parseBool(request.query.unique)
    if (unique === null) return badRequest(reply, 'unique must be true or false')
    if (!isOctetStream(request)) return unsupported(reply)
    const declared = Number(request.headers['content-length'])
    if (Number.isFinite(declared) && declared > importLimit) return tooLarge(request, reply, importLimit)
    try {
      return reply.code(201).send(await files.import(request.body, {
        directory: request.query.directory,
        name: request.query.name,
        unique,
        maxBytes: importLimit,
      }))
    } catch (err) {
      return fail(reply, err, request)
    }
  })

  // --- Internal files of an agent: metadata and raw bytes ---------------------------

  // A running agent or an open document (D4, agent-resolver.ts); an in-memory agent has no workspace here.
  const agentFiles = (id: string) => {
    const ref = runtime.getAgentOrDocument(id)
    if (!ref) return null
    const resolved = resolveAgentWorkspace(runtime, id)
    return { ref, workspace: resolved.ok ? resolved.agent.workspace : null }
  }

  const fileMeta = (id: string, path: string) => {
    const agent = agentFiles(id)
    if (!agent) return null
    if (agent.workspace) {
      const meta = agent.workspace.getFileMeta(path)
      return meta ? { agent, meta } : { agent, meta: null }
    }
    // In-memory agent (no file): through the runtime's own read.
    const file = runtime.getAgentFile(agent.ref.id, path)
    if (!file) return { agent, meta: null }
    const { content: _c, content_base64: _b, encoding: _e, agentId: _a, ...meta } = file
    return { agent, meta }
  }

  // Metadata only: Studio decides text / image / too large before fetching
  // any bytes (DOC_READ_INTERNAL_FILE never ships a binary it would discard).
  // `revision=1` adds the W3-F revision (hashing the bytes here, sending none):
  // what a write's baseRevision is checked against, as the raw read's X-ADF-Revision.
  server.get<{ Params: { id: string }; Querystring: { path?: string; revision?: string } }>('/agents/:id/files/meta', async (request, reply) => {
    const path = request.query.path
    if (!validInternalPath(path)) return badRequest(reply, 'path is required')
    const found = fileMeta(request.params.id, path)
    if (!found) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (!found.meta) return notFound(reply, `Unknown file "${path}"`)
    let revision: number | undefined
    if (request.query.revision === '1' && found.agent.workspace) {
      const bytes = found.agent.workspace.readFileBuffer(path)
      if (!bytes) return notFound(reply, `Unknown file "${path}"`)
      revision = observeRevision(found.agent.workspace, fileRevisionKey(path), bytes).revision
    }
    const ext = path.split('.').pop()?.toLowerCase() ?? ''
    return { agentId: found.agent.ref.id, ...found.meta, text: TEXT_EXTENSIONS.has(ext), ...(revision !== undefined ? { revision } : {}) }
  })

  server.get<{ Params: { id: string }; Querystring: { path?: string; maxBytes?: string } }>('/agents/:id/files/raw', async (request, reply) => {
    const path = request.query.path
    if (!validInternalPath(path)) return badRequest(reply, 'path is required')
    let maxBytes: number | undefined
    if (request.query.maxBytes !== undefined) {
      maxBytes = Number(request.query.maxBytes)
      if (!Number.isInteger(maxBytes) || maxBytes < 0) return badRequest(reply, 'maxBytes must be a non-negative integer')
    }
    const found = fileMeta(request.params.id, path)
    if (!found) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (!found.meta) return notFound(reply, `Unknown file "${path}"`)
    if (maxBytes !== undefined && found.meta.size > maxBytes) {
      return reply.code(413).send({ error: `${path} is ${found.meta.size} bytes, more than maxBytes (${maxBytes})`, code: 'too_large', size: found.meta.size, maxBytes })
    }
    let bytes: Buffer | null
    let revision: number | undefined
    if (found.agent.workspace) {
      bytes = found.agent.workspace.readFileBuffer(path)
      if (bytes) revision = observeRevision(found.agent.workspace, fileRevisionKey(path), bytes).revision
    } else {
      const file = runtime.getAgentFile(found.agent.ref.id, path)
      bytes = file ? (file.content_base64 !== undefined ? Buffer.from(file.content_base64, 'base64') : Buffer.from(file.content ?? '', 'utf-8')) : null
      revision = file?.revision
    }
    if (!bytes) return notFound(reply, `Unknown file "${path}"`)
    // W3-F: the revision a write of these bytes saves over (PUT …/files/content baseRevision).
    if (revision !== undefined) reply.header('X-ADF-Revision', String(revision))
    return reply
      .header('Content-Type', found.meta.mime_type || 'application/octet-stream')
      .header('Content-Disposition', attachment(basename(path)))
      .header('X-Content-Type-Options', 'nosniff')
      .send(bytes)
  })

  server.put<{ Params: { id: string }; Querystring: { path?: string; mimeType?: string; unique?: string; baseRevision?: string; mustNotExist?: string } }>('/agents/:id/files/raw', async (request, reply) => {
    const path = request.query.path
    if (!validInternalPath(path) || path.length > 1024) return badRequest(reply, 'path is required')
    const unique = parseBool(request.query.unique)
    if (unique === null) return badRequest(reply, 'unique must be true or false')
    // W3-F, as PUT …/files/content: the base revision as If-Match or
    // ?baseRevision (the body is the bytes), a create as If-None-Match: * or
    // ?mustNotExist=true. A unique write never replaces a file: neither applies.
    const ifMatch = request.headers['if-match']
    const baseRevision = parseBaseRevision(Array.isArray(ifMatch) ? ifMatch[0] : ifMatch) ?? parseBaseRevision(request.query.baseRevision)
    if (baseRevision === null) return badRequest(reply, 'baseRevision (or If-Match) must be a revision number from a read of this resource')
    const noneMatch = request.headers['if-none-match']
    const mustNotExistQuery = parseBool(request.query.mustNotExist)
    if (mustNotExistQuery === null) return badRequest(reply, 'mustNotExist must be true or false')
    const mustNotExist = mustNotExistQuery || (Array.isArray(noneMatch) ? noneMatch[0] : noneMatch)?.trim() === '*'
    if (unique && (baseRevision !== undefined || mustNotExist)) return badRequest(reply, 'unique writes never replace a file: send no baseRevision, If-Match, If-None-Match or mustNotExist with unique=true')
    const agent = agentFiles(request.params.id)
    if (!agent) return notFound(reply, `Unknown agent "${request.params.id}"`)
    if (!isOctetStream(request)) return unsupported(reply)
    const declared = Number(request.headers['content-length'])
    if (Number.isFinite(declared) && declared > rawLimit) return tooLarge(request, reply, rawLimit)
    const originalPath = agent.ref.filePath
    const originalWorkspace = agent.workspace
    let releaseProbe: (() => void) | undefined
    try {
      const bytes = await readCapped(request.body, rawLimit)
      // Body streaming yields to moves, document closure and other runtimes.
      // Check the current workspace again, then keep a lease through the write.
      const currentAgent = () => {
        if (runtime.isFileMoving(request.params.id)) throw new RuntimeLoopError('The file is being moved; try again in a moment.', 409, 'file_moving')
        const current = agentFiles(request.params.id)
        if (!current) throw new RuntimeLoopError(`Unknown agent "${request.params.id}"`, 404, 'not_found')
        if (current.workspace !== originalWorkspace || current.ref.filePath !== originalPath) {
          throw new RuntimeLoopError('The file changed while the upload was being read; try again.', 409, 'file_moving')
        }
        return current
      }
      currentAgent()
      if (originalWorkspace && originalPath && runtime.agentLeaseRegistry) {
        const filePath = originalPath
        releaseProbe = runtime.agentLeaseRegistry.addHostedPathsProbe(() => [filePath])
        const lease = await runtime.agentLeaseRegistry.acquire(filePath)
        if (!lease.ok) throw new RuntimeLoopError(lease.message, 409, AGENT_LEASED_CODE, { holder: lease.record.holder })
        currentAgent()
      }
      const mimeType = request.query.mimeType || AdfWorkspace.mimeTypeForPath(path)
      // The write names its writer (W3-F) and its client
      // session itself, so the file_updated it raises skips the uploader's
      // own session (D5.1 origin dedup). The revision check and the write
      // run together, with no await between them.
      let saved = path
      let revision: number | undefined
      if (agent.workspace) {
        const ws = agent.workspace
        const result = runAsRequestWrite(request, () => {
          // The stored file is read and hashed only for a check: a write without a base replaces it as before.
          if (!unique && (baseRevision !== undefined || mustNotExist)) {
            const current = fileRevision(ws, path)
            const size = ws.getFileMeta(path)?.size ?? null
            const refused = (mustNotExist ? existsAlready(path, current, size) : null) ?? staleRevision(path, current, baseRevision, size)
            if (refused) throw new RuntimeLoopError(staleRevisionMessage(refused), 409, 'stale_revision', { ...refused })
          }
          const at = runAsApiWrite(agent.ref.id, () => {
            if (unique) return ws.writeFileBufferUnique(path, bytes, mimeType)
            ws.writeFileBuffer(path, bytes, mimeType)
            return path
          })
          // The bytes in hand are what `at` holds (a unique write reuses only identical bytes): no re-read.
          return { at, revision: observeRevision(ws, fileRevisionKey(at), bytes, currentResourceWriter()).revision }
        })
        saved = result.at
        revision = result.revision
      } else {
        if (unique) return reply.code(409).send({ error: 'unique naming needs a file-backed agent', code: 'not_file_backed' })
        revision = runAsRequestWrite(request, () => runtime.writeAgentFile(agent.ref.id, path, { contentBase64: bytes.toString('base64'), mimeType, baseRevision, mustNotExist })).revision
      }
      return { agentId: agent.ref.id, success: true, path: saved, size: bytes.length, ...(revision !== undefined ? { revision } : {}) }
    } catch (err) {
      return fail(reply, err, request)
    } finally {
      if (releaseProbe) {
        releaseProbe()
        await runtime.agentLeaseRegistry?.reconcile()
      }
    }
  })

  // --- Daemon-side picker and tracked tree ----------------------------------------

  server.get<{ Querystring: { path?: string; showHidden?: string } }>('/fs/browse', async (request, reply) => {
    const showHidden = parseBool(request.query.showHidden)
    if (showHidden === null) return badRequest(reply, 'showHidden must be true or false')
    try { return await browse(settings, request.query.path, { showHidden }) } catch (err) { return fail(reply, err) }
  })

  server.get<{ Querystring: { path?: string } }>('/tracked-dirs/tree', async (request, reply) => {
    if (!settings) return reply.code(503).send({ error: 'Settings store is not configured.', code: 'unavailable' })
    try { return await scanTrackedTree(settings, request.query.path, fp => files.pendingName(fp)) } catch (err) { return fail(reply, err) }
  })

  // --- Path-addressed agent operations (files that are not loaded) -------------------

  type PathQ = { Querystring: { path?: string } }
  server.get<PathQ>('/files/agent/tables', async (request, reply) => {
    try { return await pathOps.tables(request.query.path) } catch (err) { return fail(reply, err) }
  })
  server.put<PathQ & { Body: unknown }>('/files/agent/model', async (request, reply) => {
    try { return await pathOps.setModel(request.query.path, request.body) } catch (err) { return fail(reply, err) }
  })
  server.put<PathQ & { Params: { providerId: string }; Body: unknown }>('/files/agent/providers/:providerId/credential', async (request, reply) => {
    try { return await pathOps.setProviderCredential(request.query.path, request.params.providerId, request.body) } catch (err) { return fail(reply, err) }
  })
  server.get<PathQ & { Params: { providerId: string } }>('/files/agent/providers/:providerId/credentials', async (request, reply) => {
    try { return await pathOps.getProviderCredentials(request.query.path, request.params.providerId) } catch (err) { return fail(reply, err) }
  })
  server.post<PathQ & { Body: unknown }>('/files/agent/providers', async (request, reply) => {
    try { return await pathOps.attachProvider(request.query.path, request.body) } catch (err) { return fail(reply, err) }
  })
  server.delete<PathQ & { Params: { providerId: string } }>('/files/agent/providers/:providerId', async (request, reply) => {
    try { return await pathOps.detachProvider(request.query.path, request.params.providerId) } catch (err) { return fail(reply, err) }
  })
  server.put<PathQ & { Body: unknown }>('/files/agent/mcp/credentials', async (request, reply) => {
    try { return await pathOps.setMcpCredential(request.query.path, request.body) } catch (err) { return fail(reply, err) }
  })
  server.get<{ Querystring: { path?: string; serverName?: string } }>('/files/agent/mcp/credentials', async (request, reply) => {
    try { return await pathOps.getMcpCredentials(request.query.path, request.query.serverName) } catch (err) { return fail(reply, err) }
  })
  server.post<PathQ & { Body: unknown }>('/files/agent/mcp/servers', async (request, reply) => {
    try { return await pathOps.attachMcpServer(request.query.path, request.body) } catch (err) { return fail(reply, err) }
  })
  server.delete<{ Querystring: { path?: string }; Params: { serverName: string } }>('/files/agent/mcp/servers/:serverName', async (request, reply) => {
    try { return await pathOps.detachMcpServer(request.query.path, request.params.serverName) } catch (err) { return fail(reply, err) }
  })
  server.put<PathQ & { Body: unknown }>('/files/agent/adapters/credentials', async (request, reply) => {
    try { return await pathOps.setAdapterCredential(request.query.path, request.body) } catch (err) { return fail(reply, err) }
  })
  server.get<{ Querystring: { path?: string; adapterType?: string } }>('/files/agent/adapters/credentials', async (request, reply) => {
    try { return await pathOps.getAdapterCredentials(request.query.path, request.query.adapterType) } catch (err) { return fail(reply, err) }
  })
  server.post<PathQ & { Body: unknown }>('/files/agent/adapters', async (request, reply) => {
    try { return await pathOps.attachAdapter(request.query.path, request.body) } catch (err) { return fail(reply, err) }
  })
  server.delete<PathQ & { Params: { adapterType: string } }>('/files/agent/adapters/:adapterType', async (request, reply) => {
    try { return await pathOps.detachAdapter(request.query.path, request.params.adapterType) } catch (err) { return fail(reply, err) }
  })
}

async function sendSnapshot(reply: FastifyReply, filePath: string, mode: SnapshotMode, opts: { includeSecrets?: boolean; contents?: ShareContents; signLineage?: SignShareLineage; omit?: string[] }): Promise<FastifyReply> {
  const { includeSecrets = false, contents = 'full', signLineage, omit = [] } = opts
  const snapshot = await snapshotToTemp(filePath, mode, { includeSecrets, contents, signLineage, omit })
  if (mode === 'export') {
    console.log(`[FileRoutes] Exported ${filePath} to a local caller ${includeSecrets ? 'with its plain secrets (includeSecrets)' : `without its plain secrets (${snapshot.secretsRemoved} row(s) left out)`}`)
    reply.header('X-ADF-Export-Secrets', includeSecrets ? 'included' : 'removed').header('Cache-Control', 'no-store')
  } else {
    // A client that asked for a copy without history checks this: a daemon
    // from before `contents` ignores the parameter and sends no header.
    reply.header('X-ADF-Share-Contents', contents).header('X-ADF-Share-Lineage', snapshot.lineage ? 'signed' : 'none')
      .header('X-ADF-Share-Omitted', String(omit.length))
  }
  return reply
    .header('Content-Type', 'application/octet-stream')
    .header('Content-Length', String(snapshot.size))
    .header('Content-Disposition', attachment(basename(filePath)))
    .send(streamSnapshot(snapshot))
}

function attachment(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

function parseMode(raw: unknown, fallback: SnapshotMode): SnapshotMode | null {
  if (raw === undefined || raw === null || raw === '') return fallback
  return raw === 'share' || raw === 'export' ? raw : null
}

const SHARE_OMIT_REFUSAL = 'omit must be a JSON array of table names'

/** A JSON query value: undefined when absent, null when it does not parse. */
function parseJson(raw: unknown): unknown {
  if (raw === undefined || raw === '') return undefined
  try { return JSON.parse(String(raw)) } catch { return null }
}

const SHARE_CONTENTS_REFUSAL = 'contents must be agent (no history) or full (with history)'

/** Absent is `full`, what clients from before the parameter get; null for an unknown value. */
function parseShareContents(raw: unknown): ShareContents | null {
  if (raw === undefined || raw === '') return 'full'
  return raw === 'agent' || raw === 'full' ? raw : null
}

/** 'true' / 'false' / absent (false); null for anything else. */
function parseBool(raw: string | undefined): boolean | null {
  if (raw === undefined || raw === '' || raw === 'false') return false
  if (raw === 'true') return true
  return null
}

function validInternalPath(path: unknown): path is string {
  // Reads must accept stored names that grew past the upload limit when a
  // collision added a numeric suffix. The limit belongs to incoming writes.
  return typeof path === 'string' && path.trim() !== '' && !path.includes('\0')
}

function isOctetStream(request: FastifyRequest): boolean {
  return String(request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() === 'application/octet-stream'
}

function badRequest(reply: FastifyReply, error: string) {
  return reply.code(400).send({ error, code: 'bad_request' })
}

function notFound(reply: FastifyReply, error: string) {
  return reply.code(404).send({ error, code: 'not_found' })
}

function unsupported(reply: FastifyReply) {
  return reply.code(415).send({ error: 'Send the file as the request body with Content-Type: application/octet-stream', code: 'unsupported_media_type' })
}

/** Answer, then drop the connection: the rest of the request body is never read. */
export function closeAfterResponse(request: FastifyRequest, reply: FastifyReply): void {
  // No `Connection: close` header: with it Node destroys the socket as soon as
  // the answer is written, and a client still sending gets a reset (ECONNRESET)
  // instead of the 413 body. Instead: half-close once the answer is out (the
  // client reads it, then EOF), discard what it still sends within a budget,
  // then cut the connection.
  reply.raw.once('finish', () => {
    const socket = request.raw.socket as (typeof request.raw.socket & { end?: () => void }) | undefined
    if (!socket || socket.destroyed || typeof socket.end !== 'function') return
    let drained = 0
    const cut = () => {
      clearTimeout(timer)
      if (!socket.destroyed) socket.destroy()
    }
    const timer = setTimeout(cut, DRAIN_TIMEOUT_MS)
    timer.unref?.()
    socket.once('close', () => clearTimeout(timer))
    socket.end()
    request.raw.on('data', (chunk: Buffer) => {
      drained += chunk.length
      if (drained > DRAIN_BUDGET_BYTES) cut()
    })
    request.raw.once('end', cut)
    request.raw.resume()
  })
}

/** What a refused upload may still send after its 413 before the connection is cut. */
const DRAIN_BUDGET_BYTES = 8 * MIB
const DRAIN_TIMEOUT_MS = 5_000

function tooLarge(request: FastifyRequest, reply: FastifyReply, maxBytes: number) {
  closeAfterResponse(request, reply)
  return reply.code(413).send({ error: `The body is larger than the ${Math.round(maxBytes / MIB)} MiB this route accepts`, code: 'too_large', maxBytes })
}

function sendError(reply: FastifyReply, err: unknown) {
  if (err instanceof FileOpError) return reply.code(err.statusCode).send({ ...(err.details ?? {}), error: err.message, code: err.code })
  if (err instanceof ShareOmitError) return reply.code(err.statusCode).send({ error: err.message, code: err.code })
  if (err instanceof TrackedDirError) return reply.code(err.statusCode).send({ ...(err.details ?? {}), error: err.message })
  if (err instanceof RuntimeLoopError) {
    return reply.code(err.statusCode).send({ ...(err.details ?? {}), error: err.message, ...(err.code ? { code: err.code } : {}) })
  }
  if (err instanceof RuntimeReviewRequiredError) {
    return reply.code(403).send({ error: err.message, code: err.code, agentId: err.agentId, filePath: err.filePath })
  }
  if (!(err instanceof AdfSchemaAlteredError)) console.error('[FileRoutes] Request failed:', err)
  return serverError(reply, err)
}
