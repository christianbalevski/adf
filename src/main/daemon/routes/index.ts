// Registry of daemon route modules. createDaemonHttpApi calls
// registerDaemonRoutes once, next to its other route modules.
//
// To add routes:
//   1. Write `src/main/daemon/routes/<area>-routes.ts` exporting
//      `register<Area>Routes(server, ctx)`.
//   2. Import it below and append it to DAEMON_ROUTE_MODULES (one line each).
//   3. If it needs a dependency the composition root (daemon/index.ts) owns,
//      add an optional field to DaemonRouteDeps and pass it there; read it as
//      `ctx.options.routes?.<field>`.
//   4. Document every route in docs/daemon/openapi.json (add entries only);
//      tests/openapi-coverage.test.ts fails on an undocumented route.

import type { FastifyInstance } from 'fastify'
import type { RuntimeService } from '../../runtime/runtime-service'
import type { DaemonHttpApiOptions } from '../http-api'
import type { LocalAccessOptions } from '../local-access'
import type { AgentVitalsDeps, AgentVitalsService } from '../../services/agent-vitals'
import { registerMetaRoutes, type DaemonStartedBy } from './meta-routes'
import { registerApprovalsRoutes } from './approvals-routes'
import { registerCredentialsRoutes } from './credentials-routes'
import { registerFleetRoutes } from './fleet-routes'
import { registerDashboardRoutes } from './dashboard-routes'
import { registerRegistryRoutes } from './registry-routes'
import { registerCatalogRoutes } from './catalog-routes'
import { registerMcpAdminRoutes } from './mcp-admin-routes'
import { registerOwnerEnvelopeRoutes } from './owner-envelope-routes'
import { registerComputeAdminRoutes } from './compute-admin-routes'
import { registerComputeDesktopRoutes } from './compute-desktop-routes'
import { registerComputeTransferRoutes, type ComputeTransfer } from './compute-transfer-routes'
import { registerJobRoutes } from './job-routes'
import type { GapRouteDeps } from './gap-deps'
import { registerIdentityImportRoutes } from './identity-import-routes'
import { registerFileRoutes } from './file-routes'
import type { TrackedDirWatcher } from '../dir-watcher'
import { registerClientRoutes } from './client-routes'
import type { ClientSessionRegistry } from '../client-sessions'
import { registerDocumentRoutes } from './document-routes'
import { registerCredentialValueRoutes } from './credential-value-routes'
import { registerFleetClientRoutes } from './fleet-client-routes'
import { registerPackageJobRoutes } from './package-job-routes'
import { registerAgentFileConfigRoutes } from './agent-file-config-routes'
import { registerTemplateFileRoutes } from './template-file-routes'
import { registerClientLifecycleRoutes } from './client-lifecycle-routes'
import { registerOAuthRelayRoutes } from './oauth-relay-routes'
import { registerFsFolderRoutes } from './fs-folder-routes'
import { registerIdentityTrustRoutes } from './identity-trust-routes'
import { registerRemoteAccessRoutes } from './remote-access-routes'
import type { RemoteAccessService } from '../remote-access/service'
import { registerHostBindingRoutes } from './host-binding-routes'
import { registerMcpAccessRoutes } from './mcp-access-routes'
import { registerHarnessRoutes } from './harness-routes'
import { registerLocalModelsRoutes } from './local-models-routes'
import type { LocalModelsService } from '../../local-models/contract'

/** Dependencies of route modules that DaemonHttpApiOptions does not carry. Every field is optional. */
export interface DaemonRouteDeps {
  /** GET /version: who launched this daemon run (ADF_DAEMON_STARTED_BY). */
  startedBy?: DaemonStartedBy
  /** Services the W1-D gap routes use (gap-deps.ts). */
  gaps?: GapRouteDeps
  /** Tracked-folder watcher (dir-watcher.ts): watches, autostarts new files, push source for tracked_dirs and file_renamed. Started and closed with the server. */
  trackedDirWatcher?: TrackedDirWatcher
  /** PUT /agents/:id/files/raw byte limit (default 64 MiB, ADF_DAEMON_RAW_BODY_LIMIT_MB). */
  rawFileBodyLimit?: number
  /** POST /files/import byte limit (default 1 GiB, ADF_DAEMON_IMPORT_BODY_LIMIT_MB). */
  importBodyLimit?: number
  /** Client sessions and their event stream (client-sessions.ts). Absent: the one daemon/index.ts registered (registerDaemonClientSessions), else one fed by the runtime, the approvals hub and the event bus. */
  clientSessions?: ClientSessionRegistry
  /** Remote access (remote-access/service.ts): listeners, device tokens, pairing. Absent: the routes answer 503 / 404. */
  remoteAccess?: RemoteAccessService
  /** POST /agents/:id/compute/transfer: runs the copy with the agent's own compute capabilities. Absent: 503. */
  computeTransfer?: ComputeTransfer
  /** Local models (local-models-wiring.ts): the service, loaded on first use, and the engine's stop for emergency stop. Absent: 503. */
  localModels?: { service(): Promise<Pick<LocalModelsService, 'call'>>; stopEngine(): Promise<void> }
}

export interface DaemonRouteContext {
  runtime: RuntimeService
  options: DaemonHttpApiOptions
  /** Proxy mode + local proof, for local-only routes (requireLocalCaller). */
  localAccess: LocalAccessOptions
  /** The daemon's one vitals service (its caches and fleet scan are shared by every route that reads vitals). */
  vitals: AgentVitalsService
  /** The sources `vitals` reads (createDaemonVitalsDeps). */
  vitalsDeps: AgentVitalsDeps
}

export type DaemonRouteModule = (server: FastifyInstance, ctx: DaemonRouteContext) => void

/** Append new modules at the end. */
export const DAEMON_ROUTE_MODULES: readonly DaemonRouteModule[] = [
  registerMetaRoutes,
  registerApprovalsRoutes,
  registerCredentialsRoutes,
  registerFleetRoutes,
  registerDashboardRoutes,
  registerRegistryRoutes,
  registerCatalogRoutes,
  registerMcpAdminRoutes,
  registerOwnerEnvelopeRoutes,
  registerComputeAdminRoutes,
  registerComputeDesktopRoutes,
  registerJobRoutes,
  registerIdentityImportRoutes,
  registerFileRoutes,
  registerClientRoutes,
  registerDocumentRoutes,
  registerCredentialValueRoutes,
  registerFleetClientRoutes,
  registerPackageJobRoutes,
  registerAgentFileConfigRoutes,
  registerTemplateFileRoutes,
  registerClientLifecycleRoutes,
  registerOAuthRelayRoutes,
  registerFsFolderRoutes,
  registerIdentityTrustRoutes,
  registerRemoteAccessRoutes,
  registerComputeTransferRoutes,
  registerHostBindingRoutes,
  registerMcpAccessRoutes,
  registerHarnessRoutes,
  (server, ctx) => registerLocalModelsRoutes(server, ctx),
]

export function registerDaemonRoutes(server: FastifyInstance, ctx: DaemonRouteContext): void {
  for (const register of DAEMON_ROUTE_MODULES) register(server, ctx)
}
