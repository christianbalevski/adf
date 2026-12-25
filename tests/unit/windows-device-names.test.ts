// Every place that takes a file, folder or server name asks isWindowsDeviceName, so all refuse the same names.
import { describe, expect, it } from 'vitest'
import { unsafeLocalPath } from '../../src/main/backend/local-open-grants'
import { requireAdfPath } from '../../src/main/daemon/file-ops'
import { folderNameProblem } from '../../src/main/daemon/routes/fs-folder-routes'
import { isWebAssetPath } from '../../src/main/daemon/web/assets'
import { isLocalName } from '../../src/main/services/copy-archive'
import { mcpOwnHostHome } from '../../src/main/services/mcp-server-home'
import { isWindowsDeviceName } from '../../src/shared/utils/agent-file-name'
import { mcpServerNameProblem } from '../../src/shared/utils/mcp-config'

const refusedBy: Record<string, (name: string) => boolean | Promise<boolean>> = {
  isWindowsDeviceName,
  unsafeLocalPath: (name) => unsafeLocalPath(`C:\\agents\\${name}\\a.adf`, 'win32') === 'it names a device',
  folderNameProblem: (name) => folderNameProblem(name) !== null,
  isWebAssetPath: (name) => !isWebAssetPath(`assets/${name}`),
  isLocalName: (name) => !isLocalName(name, 'win32'),
  ...(process.platform === 'win32' && {
    requireAdfPath: (name: string) => requireAdfPath(`C:\\agents\\${name}\\a.adf`).then(() => false, (error: Error) => error.message.includes('reserved device name')),
  }),
}

describe('Windows device names', () => {
  it.each(Object.keys(refusedBy))('%s', async (check) => {
    for (const name of ['CON', 'nul.txt', 'aux .log', 'conin$', 'CONOUT$', 'com0', 'lpt¹']) expect(await refusedBy[check](name), name).toBe(true)
    for (const name of ['console', 'com10', 'nul-l', 'a.con']) expect(await refusedBy[check](name), name).toBe(false)
  })

  it('MCP server names', () => {
    for (const name of ['con', 'com0', 'lpt9']) {
      expect(mcpServerNameProblem(name), name).toMatch(/reserved on Windows/)
      expect(() => mcpOwnHostHome(name, { kind: 'app' }), name).toThrow(/reserved device name/)
    }
    expect(mcpServerNameProblem('console')).toBeNull()
  })
})
