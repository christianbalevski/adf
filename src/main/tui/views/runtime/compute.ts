// The Compute page and /compute run the `adf compute` commands on this connection.

import * as computeNs from '../../../cli/compute'
import type { UnreadableAgent } from '../../../../shared/types/compute.types'
import type { Environment } from '../../../../shared/utils/compute-inventory'
import type { DaemonClient } from '../../api/client'
import { cjs } from '../../interop'

const { COMPUTE_COMMANDS, formatCompute, printableResult, runCompute } = cjs(computeNs)

export { COMPUTE_COMMANDS }

export const computeCommand = (client: DaemonClient, args: string[]): Promise<unknown> => runCompute(args, (method, path, body, timeoutMs = 900_000) => {
  const [route, search] = path.split('?')
  return client.request(method, route, { body, query: Object.fromEntries(new URLSearchParams(search)), timeoutMs })
})

/** The environments, for a table: names are other people's text, so cleaned first. */
export const computeRows = async (client: DaemonClient): Promise<Environment[]> => printableResult(await computeCommand(client, ['list']) as Environment[])

/** The agents whose config cannot be read, so that no environment names them. */
export const unreadableAgents = async (client: DaemonClient): Promise<UnreadableAgent[]> =>
  (printableResult(await computeCommand(client, ['agents'])) as UnreadableAgent[]).filter(a => a.problem)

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
