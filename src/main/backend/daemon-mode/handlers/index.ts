import type { DaemonHandlerTable, DaemonSendHandlerTable } from '../context'
import { DOCUMENT_HANDLERS, DOCUMENT_SEND_HANDLERS } from '../documents'
import { APP_HANDLERS } from './app'
import { CORE_HANDLERS } from './core'
import { SETTINGS_IDENTITY_HANDLERS } from './settings-identity'
import { FLEET_HANDLERS } from './fleet'
import { MCP_HANDLERS } from './mcp'
import { ADAPTER_HANDLERS } from './adapters'
import { REGISTRY_HANDLERS } from './registries'
import { REMOTE_PICKER_HANDLERS } from '../remote/picker-handlers'

/**
 * Every daemon-mode invoke handler, one domain table per line. A channel
 * with no entry is not registered
 * (tests/backend/daemon-mode-handlers.test.ts fails on it).
 */
export const DAEMON_MODE_HANDLERS: DaemonHandlerTable = {
  ...APP_HANDLERS,
  ...CORE_HANDLERS,
  ...SETTINGS_IDENTITY_HANDLERS,
  ...FLEET_HANDLERS,
  ...MCP_HANDLERS, ...ADAPTER_HANDLERS, ...REGISTRY_HANDLERS,
  ...DOCUMENT_HANDLERS,
  ...REMOTE_PICKER_HANDLERS,
}

/** Every daemon-mode `send` handler (renderer `ipcRenderer.send`). */
export const DAEMON_MODE_SEND_HANDLERS: DaemonSendHandlerTable = {
  ...DOCUMENT_SEND_HANDLERS,
}
