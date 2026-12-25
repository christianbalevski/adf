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
import { agentServerUses, hasVariables } from '../src/main/services/mcp-access'
import { listAdfFilesCached } from '../src/main/utils/adf-file-scan'
import { cleanText } from '../src/shared/utils/review-text'

async function main(): Promise<void> {
  const settingsPath = process.argv[2] ?? defaultSettingsPath()
  const data = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>
  const settings = { get: (key: string): unknown => data[key] }
  const reviews = new AgentReviews(settings)

  const networks = new AgentNetworks(() => data.compute)
  const waiting: string[] = []
  let keep = 0
  let files = 0
  const unread: string[] = []
  for (const root of storedDirs(settings)) {
    for (const filePath of await listAdfFilesCached(root, maxDepthOf(settings))) {
      files++
      try {
        const { config, error } = AdfDatabase.peekBootStatusDetailed(filePath)
        if (!config) throw new Error(error ?? 'no agent config')
        for (const use of agentServerUses(config, data.mcpServers, data.compute, identityOf({}, filePath), networks.get(config.id))) {
          if (!use.needed) continue
          if (reviews.covers(config, filePath) && !hasVariables(use)) { keep++; continue }
          const names = [...use.variables.map(v => v.name), ...use.unreadable]
          waiting.push(`  ${cleanText(config.name)} (${cleanText(basename(filePath))}): ${cleanText(use.server)}, ${names.length ? `sets ${names.map(cleanText).join(', ')}` : 'never accepted in a review'}`)
        }
      } catch (err) {
        unread.push(`  ${cleanText(filePath)}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }
  console.log(`${files} agent files in tracked folders.`)
  console.log(`${keep} uses of a Settings server keep working.`)
  console.log(`${waiting.length} would wait for your approval${waiting.length ? ':' : '.'}`)
  for (const line of waiting) console.log(line)
  if (unread.length) console.log(['Could not be read:', ...unread].join('\n'))
}

void main()
