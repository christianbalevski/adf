import { IPC } from '../../../../shared/constants/ipc-channels'
import type { HostBindingChange, HostBindingList, HostBindingRow } from '../../../../shared/types/host-bindings.types'
import type { DaemonHandlerTable } from '../context'

/** The owner's switch for stream bindings that run a program on the runtime's computer. */
export const HOST_BINDING_HANDLERS: DaemonHandlerTable = {
  [IPC.HOST_BINDINGS_LIST]: async (ctx, _event, args?: { agent?: string; environment?: boolean }) => {
    const client = await ctx.ready()
    return client.request<HostBindingList>('GET', '/host-bindings', {
      query: { ...(args?.agent ? { agent: args.agent } : {}), ...(args?.environment ? { environment: 'true' } : {}) },
    })
  },

  [IPC.HOST_BINDINGS_SET]: async (ctx, _event, change: HostBindingChange) => {
    try {
      const client = await ctx.ready()
      return { success: true, ...await client.request<{ binding: HostBindingRow | null }>('PUT', '/host-bindings', { body: change }) }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  },
}
