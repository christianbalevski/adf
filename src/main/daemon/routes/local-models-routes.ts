// Local models: one route per operation of LOCAL_MODELS_ROUTES
// (src/shared/daemon-client/local-models.ts), answered by LocalModelsService.
//
// Long work: every operation is the service's own, never the request's, so a
// client that goes away stops nothing. An answer that takes longer than HOLD_MS
// (a model load, a benchmark) becomes a job, `202 { jobId, job }`: Node's fetch
// drops a request after 5 minutes without an answer, and proxies earlier. The
// daemon client reads GET /jobs/:jobId until the job ends, so LocalModelsCall
// is one promise either way. Downloads and engine installs answer at once;
// GET /local-models shows their progress.
//
// Access: the daemon's token or a device token, like the other settings.
// engine.key is a stored secret: this machine only, with the local proof.

import { stat, realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { LOCAL_MODELS_ROUTES } from '../../../shared/daemon-client/local-models'
import {
  LOCAL_MODELS_SETTINGS_KEY,
  type LocalModelsArgs, type LocalModelsErrorCode, type LocalModelsOp, type LocalModelsSettings,
} from '../../../shared/types/local-models.types'
import { containsPath } from '../../utils/tracked-paths'
import { browseRoots } from '../file-ops'
import { requireLocalCaller } from '../identity-routes'
import { JobLimitError, jobsFor } from '../jobs'
import { getRequestAuth } from '../remote-access/request-auth'
import { requireLocalProof } from './identity-import-routes'
import type { DaemonRouteContext } from './index'
import { badRequest, serverError, unavailable } from './route-helpers'

/** How long a request waits for its answer before the work becomes a job. Below the clients' 15 s request timeout. */
const HOLD_MS = 5_000

const KEY_REFUSAL = 'The local models key is shown only on the daemon\'s own machine: this request lacks the local proof (X-ADF-Local-Proof, the daemon-local-proof file next to the daemon settings).'

const STATUS: Record<LocalModelsErrorCode, number> = {
  unsupported_platform: 501,
  disabled: 409,
  engine_not_installed: 409,
  engine_failed: 502,
  engine_busy: 409,
  model_not_found: 404,
  model_not_installed: 409,
  model_load_failed: 502,
  not_enough_disk: 507,
  gated: 403,
  network: 502,
  bad_option: 400,
  bad_request: 400,
  not_deletable: 409,
  secret_store_locked: 409,
}

const hasControl = (value: string): boolean => [...value].some((c) => c < ' ' || c === '\u007f')
/** One line: the values end up in the engine's preset file, where a line break would start another option. */
const line = (max: number) => z.string().max(max, `can have at most ${max} characters`).refine((s) => !hasControl(s), 'cannot contain line breaks or control characters')
const text = (max: number) => line(max).refine((s) => s.trim().length > 0, 'cannot be empty')
const whole = (min: number, max: number) => {
  const message = `must be a whole number from ${min} to ${max}`
  return z.number({ message }).int(message).min(min, message).max(max, message)
}
const folder = text(4096).refine((s) => isAbsolute(s), 'must be an absolute path')
const model = z.object({ model: text(1024) }).strict()
const none = z.object({}).strict()

const options = z.object({
  context: whole(512, 16_777_216).optional(),
  kvCache: z.enum(['f16', 'q8_0', 'q4_0']).optional(),
  speculative: z.boolean().optional(),
  gpuLayers: whole(0, 10_000).optional(),
  vision: z.boolean().optional(),
  keepLoaded: z.boolean().optional(),
  advanced: z.array(z.object({
    key: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/i, 'must be an option\'s long name without dashes in front, for example top-k'),
    value: line(4096),
  }).strict()).max(100).optional(),
}).strict()

const ARGS: { [Op in LocalModelsOp]: z.ZodType<unknown, z.ZodTypeDef, unknown> } = {
  'state': none,
  'settings.update': z.object({
    enabled: z.boolean().optional(),
    // An empty string takes the default folder again: JSON has no `undefined`.
    modelsDir: z.union([z.literal('').transform(() => undefined), folder]).optional(),
    folders: z.array(folder).max(100).optional(),
    device: z.enum(['auto', 'gpu', 'cpu']).optional(),
    parallel: whole(1, 64).optional(),
    maxLoaded: whole(1, 64).optional(),
    idleMinutes: whole(0, 525_600).optional(),
    memoryLimitGb: whole(0, 65_536).optional(),
    port: whole(1, 65_535).optional(),
  }).strict(),
  'engine.install': z.object({ version: z.string().regex(/^b\d{1,9}$/, 'must be a llama.cpp build, for example b13663').optional() }).strict(),
  'engine.check': none,
  'engine.start': none,
  'engine.stop': none,
  'engine.log': none,
  'engine.key': none,
  'catalog.tested': none,
  'catalog.search': z.object({ query: line(200).optional(), sort: z.enum(['trending', 'downloads', 'recent']).optional(), cursor: line(8192).optional() }).strict(),
  'catalog.detail': z.object({ repo: z.string().regex(/^(?!.*\.\.)[\w.-]{1,96}\/[\w.-]{1,96}$/, 'must be a Hugging Face repository, <owner>/<name>') }).strict(),
  'model.download': model,
  'model.pause': model,
  'model.delete': model,
  'model.load': model,
  'model.unload': model,
  'model.options': z.object({ model: text(1024), options }).strict(),
  'model.benchmark': model,
  'token.set': z.object({ token: line(1024) }).strict(),
}

/** The first problem as a sentence that names the field. */
function problemOf(error: z.ZodError): string {
  const issue = error.issues[0]
  // A union (modelsDir) reports its last branch, the general one.
  const inner = issue.code === 'invalid_union' ? issue.unionErrors.at(-1)?.issues[0] ?? issue : issue
  const field = inner.path.join('.')
  if (inner.code === 'unrecognized_keys') return `Unknown ${inner.keys.length === 1 ? 'field' : 'fields'}${field ? ` in ${field}` : ''}: ${inner.keys.join(', ')}.`
  if (inner.code === 'invalid_type' && inner.expected !== 'integer' && inner.expected !== 'number') return inner.received === 'undefined' ? `${field} is required.` : `${field || 'The body'} must be ${inner.expected === 'object' || inner.expected === 'array' ? 'an' : 'a'} ${inner.expected}.`
  if (inner.code === 'invalid_enum_value') return `${field} must be one of: ${inner.options.join(', ')}.`
  return `${field} ${inner.message}.`
}

type Failure = { status: number; error: string; code: string }

/** A LocalModelsError, or another error of the service that names one of its codes; null: a fault of the daemon. */
function refusal(err: unknown): Failure | null {
  const code = (err as { code?: unknown } | null)?.code
  if (!(err instanceof Error) || typeof code !== 'string' || !Object.hasOwn(STATUS, code)) return null
  return { status: STATUS[code as LocalModelsErrorCode], error: err.message, code }
}

/**
 * The folders another computer may name: the ones its picker lists
 * (GET /fs/browse), as POST /fs/folders. Folders already in the settings stay
 * valid, so it can still change the rest of the list.
 */
async function remoteFolderProblem(ctx: DaemonRouteContext, patch: Partial<LocalModelsSettings>): Promise<string | null> {
  const store = ctx.options.settingsStore
  const saved = store?.get(LOCAL_MODELS_SETTINGS_KEY) as Partial<LocalModelsSettings> | undefined
  const known = new Set([saved?.modelsDir, ...(saved?.folders ?? [])])
  const added = [patch.modelsDir, ...(patch.folders ?? [])].filter((path): path is string => !!path && !known.has(path))
  if (added.length === 0) return null
  const roots = await browseRoots(store)
  for (const path of added) {
    let real: string
    try {
      real = await realpath(path)
      if (!(await stat(real)).isDirectory()) return `Not a folder: ${path}`
    } catch {
      return `No such folder: ${path}`
    }
    if (!roots.some((root) => containsPath(root.path, real))) {
      return `Outside the folders this daemon lists (home, tracked folders, agents folder, ADF_DAEMON_BROWSE_ROOTS): ${path}. Choose it on the server itself.`
    }
  }
  return null
}

export function registerLocalModelsRoutes(server: FastifyInstance, ctx: DaemonRouteContext, holdMs = HOLD_MS): void {
  const jobs = jobsFor(ctx.options)

  const handle = async (op: LocalModelsOp, request: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    if (op === 'engine.key') {
      if (!requireLocalCaller(request, reply, ctx.localAccess, 'The local models key can be read')) return reply
      if (!requireLocalProof(request, reply, ctx.localAccess.localProof ?? null, KEY_REFUSAL)) return reply
      void reply.header('Cache-Control', 'no-store')
    }
    const { args: from } = LOCAL_MODELS_ROUTES[op]
    const parsed = ARGS[op].safeParse((from === 'query' ? request.query : from === 'body' ? request.body : undefined) ?? {})
    if (!parsed.success) {
      const code: LocalModelsErrorCode = parsed.error.issues[0].path[0] === 'options' ? 'bad_option' : 'bad_request'
      return reply.code(400).send({ error: problemOf(parsed.error), code })
    }
    if (op === 'settings.update' && getRequestAuth(request.raw)?.kind === 'device') {
      const problem = await remoteFolderProblem(ctx, parsed.data as Partial<LocalModelsSettings>)
      if (problem) return badRequest(reply, problem)
    }
    const load = ctx.options.routes?.localModels?.service
    if (!load) return unavailable(reply, 'Local models are not available on this daemon.')

    const work = load().then((service) => service.call(op, (from === 'none' ? undefined : parsed.data) as LocalModelsArgs<typeof op>))
    let timer: ReturnType<typeof setTimeout> | undefined
    const held = new Promise<'held'>((resolve) => { timer = setTimeout(() => resolve('held'), holdMs) })
    try {
      const first = await Promise.race([work.then((result) => ({ result })), held])
      if (first !== 'held') return first.result
      const job = jobs.start(`local-models.${op}`, () => work.then(
        (result) => ({ ok: true, result }),
        (err: unknown) => {
          const failure = refusal(err)
          if (!failure) throw err
          return { ok: false, ...failure }
        },
      ))
      return await reply.code(202).send({ jobId: job.id, job })
    } catch (err) {
      if (err instanceof JobLimitError) {
        work.catch(() => {}) // It goes on; GET /local-models shows how it ends.
        return reply.code(429).send({ error: err.message, code: err.code })
      }
      const failure = refusal(err)
      return failure ? reply.code(failure.status).send({ error: failure.error, code: failure.code }) : serverError(reply, err)
    } finally {
      clearTimeout(timer)
    }
  }

  for (const [op, { method, path }] of Object.entries(LOCAL_MODELS_ROUTES)) {
    server.route({ method, url: path, handler: (request, reply) => handle(op as LocalModelsOp, request, reply) })
  }
}
