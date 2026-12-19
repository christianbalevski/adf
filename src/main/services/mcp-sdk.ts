import { createRequire } from 'node:module'
import { lazyRequire } from '../utils/lazy-require'

// The SDK builds its schemas on import. Keep it off daemon and embedded boot,
// and use one CJS copy so OAuth errors share their constructor with the transport.
export const mcpClient = lazyRequire<typeof import('@modelcontextprotocol/sdk/client')>('@modelcontextprotocol/sdk/client')
export const mcpHttp = lazyRequire<typeof import('@modelcontextprotocol/sdk/client/streamableHttp.js')>('@modelcontextprotocol/sdk/client/streamableHttp.js')
export const mcpAuth = lazyRequire<typeof import('@modelcontextprotocol/sdk/client/auth.js')>('@modelcontextprotocol/sdk/client/auth.js')
export const mcpFraming = lazyRequire<typeof import('@modelcontextprotocol/sdk/shared/stdio.js')>('@modelcontextprotocol/sdk/shared/stdio.js')

const _require = createRequire(import.meta.url)
type Stdio = typeof import('@modelcontextprotocol/sdk/client/stdio.js')
let stdio: Stdio | undefined
export function mcpStdio(): Stdio {
  return stdio ??= loadStdioTransportHidden(_require.resolve('@modelcontextprotocol/sdk/client/stdio.js'))
}

/**
 * The SDK's StdioClientTransport sets `windowsHide` only when it detects
 * Electron's main process (`'type' in process`). The daemon and the CLI run
 * as Node (ELECTRON_RUN_AS_NODE), detached with no console, so on Windows
 * every host stdio MCP server (npx/uvx shims, node) got its own visible
 * console window. stdio.js is loaded against a cross-spawn that always sets
 * `windowsHide`; every other cross-spawn user keeps the real module.
 */
function loadStdioTransportHidden(stdioPath: string): Stdio {
  const crossSpawnPath = createRequire(stdioPath).resolve('cross-spawn')
  type CrossSpawn = (command: string, args?: readonly string[], options?: object) => unknown
  const real = _require(crossSpawnPath) as CrossSpawn
  const hidden = Object.assign(
    (command: string, args?: readonly string[], options?: object) => real(command, args, { ...options, windowsHide: true }),
    real,
  )
  const cached = _require.cache[crossSpawnPath]!
  cached.exports = hidden
  try {
    return _require(stdioPath)
  } finally {
    cached.exports = real
  }
}
