/**
 * Which agents wait for the owner's approval of an MCP server of the runtime's
 * settings once this version runs. Reads the settings file and the agent files;
 * writes nothing and needs no running runtime.
 *
 *   npx tsx --tsconfig tsconfig.node.json scripts/mcp-access-count.ts [SETTINGS_FILE]
 */
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { AdfDatabase } from '../src/main/adf/adf-database'
import { identityOf } from '../src/main/daemon/mcp-access-owner'
import { defaultSettingsPath } from '../src/main/daemon/file-settings-store'
import { maxDepthOf, storedDirs } from '../src/main/daemon/tracked-dirs'
import { AgentNetworks } from '../src/main/services/agent-network'
import { AgentReviews } from '../src/main/services/agent-review'
import { accessState, agentServerUses, existingAgents, hasVariables } from '../src/main/services/mcp-access'
import { acceptedIds, McpAccessGrants } from '../src/main/services/mcp-access-grants'
import { listAdfFilesCached } from '../src/main/utils/adf-file-scan'
import type { AgentConfig } from '../src/shared/types/adf-v02.types'
import { cleanText } from '../src/shared/utils/review-text'

async function main(): Promise<void> {
  const data = JSON.parse(readFileSync(process.argv[2] ?? defaultSettingsPath(), 'utf-8')) as Record<string, unknown>
  // In memory only: what a review record settles on is not saved here.
  const settings = { get: (key: string): unknown => data[key], set: (key: string, value: unknown): void => { data[key] = value } }
  const grants = McpAccessGrants.for(settings)
  const networks = new AgentNetworks(() => data.compute)
  const waiting: string[] = []
  const unread: string[] = []
  const agents: Array<{ config: AgentConfig; filePath: string }> = []
  let keep = 0
  let open = 0
  let rejected = 0
  for (const root of storedDirs(settings)) {
    for (const filePath of await listAdfFilesCached(root, maxDepthOf(settings))) {
      try {
        const { config, error } = AdfDatabase.peekBootStatusDetailed(filePath)
        if (!config) throw new Error(error ?? 'no agent config')
        agents.push({ config, filePath })
      } catch (err) {
        unread.push(`  ${cleanText(filePath)}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }
  // No identity key is read here, so an agent accepted by its identity is undecided.
  const { existing, undecided } = existingAgents(agents, acceptedIds(data.reviewedAgents), new AgentReviews(settings))
  for (const agent of agents) {
    const { config, filePath } = agent
    try {
      for (const use of agentServerUses(config, { registrations: data.mcpServers, compute: data.compute, network: networks.get(config.id) }, identityOf({}, filePath))) {
        const state = accessState(use, grants, { agentId: config.id, filePath })
        if (state === 'not_needed') continue
        if (state === 'revoked') { rejected++; continue }
        if (state === 'allowed') { keep++; continue }
        if (existing.includes(agent) && !hasVariables(use)) { keep++; continue }
        if (undecided.includes(config.id) && !hasVariables(use)) { open++; continue }
        const names = [...use.variables.map(v => v.name), ...use.files.map(f => `the file ${f.path}`), ...use.unreadable]
        waiting.push(`  ${cleanText(config.name)} (${cleanText(basename(filePath))}): ${cleanText(use.server)}, ${names.length ? `supplies ${names.map(cleanText).join(', ')}` : 'not accepted in a review, or one of several files with its id'}`)
      }
    } catch (err) {
      unread.push(`  ${cleanText(filePath)}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  console.log(`${agents.length + unread.length} agent files in tracked folders.`)
  console.log(`${keep} uses of a Settings server keep working.`)
  if (open) console.log(`${open} more keep working if the file is the agent you accepted. ADF checks that with your identity key, which is not read here.`)
  if (rejected) console.log(`${rejected} stay off: you rejected or revoked them.`)
  console.log(`${waiting.length} would wait for your approval${waiting.length ? ':' : '.'}`)
  for (const line of waiting) console.log(line)
  if (unread.length) console.log(['Could not be read:', ...unread].join('\n'))
}

void main()
