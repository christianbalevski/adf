// The Compute page and /compute run the `adf compute` commands on this connection.

import * as computeNs from '../../../cli/compute'
import type { DaemonClient } from '../../api/client'
import { cjs } from '../../interop'

const { COMPUTE_COMMANDS, formatCompute, runCompute } = cjs(computeNs)

export { COMPUTE_COMMANDS }

export const computeCommand = (client: DaemonClient, args: string[]): Promise<unknown> => runCompute(args, (method, path, body) => {
  const [route, search] = path.split('?')
  return client.request(method, route, { body, query: Object.fromEntries(new URLSearchParams(search)), timeoutMs: 900_000 })
})

const here = (text: string) => text.replaceAll('adf compute', '/compute')

/** Help, results and refusals name the command as it is typed here. */
export async function computeOutput(client: DaemonClient, args: string[]): Promise<{ text: string; failed: boolean }> {
  try {
    const result = await computeCommand(client, args)
    return { text: typeof result === 'string' ? here(result) : formatCompute(result), failed: false }
  } catch (err) {
    return { text: here(err instanceof Error ? err.message : String(err)), failed: true }
  }
}
