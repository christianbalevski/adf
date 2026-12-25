import { createHash } from 'node:crypto'
import type { NetworkRule } from '../../shared/utils/agent-network'

// How an agent's network limit becomes a container. The limit is fixed when
// a container is made: another limit means another container on the same disk.

type Run = (args: string[], timeout?: number) => Promise<{ code: number; stdout: string; stderr: string }>

/** The limit a container was made for (networkRuleKey). */
export const NETWORK_RULE_LABEL = 'io.adf.network-rule'

/** A limit as a label: its mode and a digest of the agent and the whole rule. */
export function networkRuleKey(agentId: string, rule: NetworkRule | undefined): string {
  return rule ? rule.mode + ':' + createHash('sha256').update(JSON.stringify([agentId, { ...rule, unreadable: undefined }])).digest('hex') : 'none'
}

/** The label as podman prints it. Containers from before limits have none. */
export function readNetworkRuleKey(label: string | undefined): string {
  return !label || label === '<no value>' ? 'none' : label
}

/** The network part of `podman run` for an agent's container. */
export function podmanNetworkArgs(rule: NetworkRule | undefined, open: string[]): string[] {
  if (!rule) return ['--network=bridge', ...open]
  // A disk from before the limit can carry the proxy variables of this computer.
  const proxies = ['http_proxy', 'https_proxy', 'all_proxy'].flatMap(name => [name, name.toUpperCase()])
  return ['--network=none', '--security-opt=no-new-privileges', '--cap-drop=NET_RAW', '--http-proxy=false', ...proxies.flatMap(name => ['-e', name + '='])]
}

/** Images that hold the disk of one agent's container. */
export const CARRIED_DISKS = 'localhost/adf-workspace:'
const carriedTag = (name: string) => CARRIED_DISKS + name

/** The disk a removed container left for the next one with its name. */
export async function carriedDisk(run: Run, name: string): Promise<string | undefined> {
  const images = await run(['images', '--quiet', '--filter', 'reference=' + carriedTag(name)])
  // Never start on an empty disk because Podman did not answer.
  if (images.code) throw new Error('Could not check for the saved disk of ' + name + '. Check Podman and retry. ' + images.stderr.slice(-300))
  return /^[a-f0-9]{12}/.test(images.stdout) ? carriedTag(name) : undefined
}

/** Remove a container but keep its disk. A failure leaves the container, and
 * the next start tries again. */
export async function carryDisk(run: Run, name: string): Promise<void> {
  for (const [args, timeout] of [
    [['stop', '-t', '5', name], 30_000],
    [['commit', name, carriedTag(name)], 900_000],
    [['rm', '-f', name], 60_000],
  ] as [string[], number][]) {
    const result = await run(args, timeout)
    if (result.code) throw new Error('The network limit changed, but the workspace could not be moved to a new container. Its files are kept. ' + result.stderr.slice(-300))
  }
}

export async function dropCarriedDisk(run: Run, name: string): Promise<void> {
  if (!await carriedDisk(run, name)) return
  const removed = await run(['image', 'rm', carriedTag(name)])
  if (removed.code) {
    throw new Error(`Removed ${name} but not its disk. Run podman image rm ${carriedTag(name)}. ${removed.stderr.slice(-300)}`)
  }
}
