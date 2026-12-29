/**
 * The home dashboard's slices (split so each tile loads as its data
 * resolves) and the single-provider Test. Shared by Studio's DASHBOARD_* /
 * PROVIDER_TEST handlers and the daemon's /dashboard routes.
 */

import type { AdapterRegistration, McpServerRegistration, ProviderConfig } from '../../shared/types/ipc.types'
import { availableProviders } from '../../shared/local-models/provider-availability'
import { LOCAL_MODELS_SETTINGS_KEY, LOCAL_PROVIDER_ID } from '../../shared/types/local-models.types'
import type { ProviderChecks } from './provider-checks'

export interface QuickStatsSource {
  get(key: string): unknown
  installedPackageCount(): number
  /** getTokenUsageService().getSummary(). */
  tokenSummary(): unknown
}

/** Slice 1: instant. Settings reads + in-memory services. */
export function buildQuickStats(src: QuickStatsSource) {
  const providers = (src.get('providers') as ProviderConfig[]) ?? []
  const mcpServers = (src.get('mcpServers') as McpServerRegistration[]) ?? []
  const adapters = (src.get('adapters') as AdapterRegistration[]) ?? []
  const compute = (src.get('compute') as { hostAccessEnabled?: boolean } | undefined) ?? {}

  return {
    providers: { total: availableProviders(providers, src.get(LOCAL_MODELS_SETTINGS_KEY)).length },
    mcp: { configured: mcpServers.length },
    adapters: {
      configured: adapters.length,
      types: Array.from(new Set(adapters.map((a) => a.type).filter(Boolean))),
    },
    packages: { total: src.installedPackageCount() },
    hostAccess: { enabledGlobally: !!compute.hostAccessEnabled },
    tokens: src.tokenSummary(),
  }
}

/** Slice 2: provider connection tests (session-cached, honours the opt-out). */
export async function runDashboardProviderTests(providers: ProviderConfig[], checks: ProviderChecks) {
  let ok = 0
  let failed = 0
  let offline = 0
  let unconfigured = 0
  await Promise.all(providers.map(async (cfg) => {
    const result = await checks.autoCheck(cfg)
    // Always listed: without a model it is not a provider to set up.
    if (cfg.id === LOCAL_PROVIDER_ID && result === 'unconfigured') return
    if (result === 'ok') ok++
    else if (result === 'failed') failed++
    else if (result === 'offline') offline++
    else if (result === 'unconfigured') unconfigured++
  }))
  return { ok, failed, offline, unconfigured }
}

/**
 * Test a single provider's connection. `force` busts the session cache so the
 * Settings "Test" button always re-checks live; otherwise this is an
 * automatic check and honours the opt-out ('unknown' when it skipped).
 */
export async function testProviderById(providers: ProviderConfig[], providerId: string | undefined, force: boolean, checks: ProviderChecks) {
  const cfg = providers.find((p) => p.id === providerId)
  if (!cfg) return { status: 'unconfigured' as const }
  // force = the owner clicked Test; the automatic first-sight test honors the opt-out.
  if (force !== true) {
    const auto = await checks.autoCheck(cfg)
    return { status: auto === 'unchecked' ? 'unknown' as const : auto }
  }
  const status = await checks.test(cfg, true)
  return { status }
}

export type AgentMetaPeek = { autostart: boolean; autonomous: boolean; hostAccess: boolean }

export interface AgentStatsSource {
  /** The .adf files under one tracked root, as canonical paths (listAdfFilesCached). */
  listAdfFiles(root: string, maxDepth: number): Promise<string[]>
  /** mtime-cached AdfDatabase.peekAgentMeta (the daemon's is async and yields between files). */
  peekMeta(filePath: string): AgentMetaPeek | null | Promise<AgentMetaPeek | null>
}

/** Slice 4: readonly peek across tracked .adf files. */
export async function buildAgentStats(trackedDirs: string[], src: AgentStatsSource) {
  const seen = new Set<string>()
  const uniqueFiles: string[] = []
  for (const dir of trackedDirs) {
    for (const file of await src.listAdfFiles(dir, 5)) {
      if (seen.has(file)) continue
      seen.add(file)
      uniqueFiles.push(file)
    }
  }

  let autostart = 0
  let autonomous = 0
  let hostAccessAgents = 0
  for (const filePath of uniqueFiles) {
    // mtime-keyed — an unchanged agent file is never reopened.
    const meta = await src.peekMeta(filePath)
    if (!meta) continue
    if (meta.autostart) autostart++
    if (meta.autonomous) autonomous++
    if (meta.hostAccess) hostAccessAgents++
  }

  return { total: uniqueFiles.length, autostart, autonomous, hostAccessAgents }
}
