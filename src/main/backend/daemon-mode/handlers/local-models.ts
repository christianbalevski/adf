import { IPC } from '../../../../shared/constants/ipc-channels'
import { DaemonError } from '../../../../shared/daemon-client'
import { LOCAL_MODELS_ROUTES } from '../../../../shared/daemon-client/local-models'
import type { LocalModelsCall, LocalModelsOp } from '../../../../shared/types/local-models.types'
import type { LocalModelsAnswer } from '../../../../preload/api'
import type { DaemonHandlerTable } from '../context'

/** Every operation of the runtime's local models. A refusal is an answer: a rejected invoke would lose its code. */
export const LOCAL_MODELS_HANDLERS: DaemonHandlerTable = {
  [IPC.LOCAL_MODELS_CALL]: async (ctx, _event, call?: { op?: unknown; args?: unknown }): Promise<LocalModelsAnswer> => {
    const op = call?.op
    if (typeof op !== 'string' || !Object.hasOwn(LOCAL_MODELS_ROUTES, op)) return { ok: false, error: 'Unknown local models operation.', code: 'bad_request' }
    try {
      const client = await ctx.ready()
      const run = client.localModels as (op: LocalModelsOp, args?: unknown) => ReturnType<LocalModelsCall>
      return { ok: true, result: await run(op as LocalModelsOp, call?.args) }
    } catch (err) {
      const body = err instanceof DaemonError ? err.body as { code?: unknown; message?: unknown } | null : null
      if (err instanceof DaemonError && err.status === 404 && String(body?.message).startsWith('Route ')) {
        return { ok: false, error: 'This server has no local models. Update ADF there, then restart the server.', code: 'not_supported' }
      }
      const code = body?.code
      return { ok: false, error: err instanceof Error ? err.message : String(err), ...(typeof code === 'string' ? { code } : {}) }
    }
  },
}
