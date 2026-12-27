/** What a tool description tells the agent about another tool or about syntax, checked against what that tool does. */
import { describe, expect, it } from 'vitest'
import { DbQueryTool } from '../../../src/main/tools/built-in/db-query.tool'
import { SysGetMetaTool } from '../../../src/main/tools/built-in/sys-get-meta.tool'
import { metaHandlers } from '../../../src/main/tools/shell/commands/meta'
import { ShellTool } from '../../../src/main/tools/shell/shell.tool'
import { ToolRegistry } from '../../../src/main/tools/tool-registry'

const workspace = { getAgentConfig: () => ({ limits: {} }), insertLog: () => {}, listFiles: () => [] } as never

describe('tool descriptions', () => {
  it('sys_get_meta does not point at db_query, which refuses adf_meta', async () => {
    const refused = await new DbQueryTool().execute({ sql: 'SELECT key, protection FROM adf_meta' }, workspace)
    expect(refused.isError).toBe(true)
    expect(refused.content).toContain('sys_get_meta for adf_meta')
    expect(new SysGetMetaTool().description).not.toContain('db_query')
  })

  it('`meta list` does not promise the protection it leaves out', () => {
    const meta = metaHandlers.find(h => h.name === 'meta')!
    expect(meta.helpText).not.toContain('with protection')
  })

  it('adf_shell says that a background & is refused, as the parser does', async () => {
    const shell = new ShellTool(new ToolRegistry(), workspace, { name: 'agent-1', tools: [{ name: 'adf_shell', enabled: true }], limits: {} } as never, null)
    const result = JSON.parse((await shell.execute({ command: 'echo one & echo two' }, workspace)).content as string)
    expect(result.exit_code).not.toBe(0)
    expect(result.stdout).toBe('')
    expect(shell.description).toContain('background `&` (the command is refused)')
  })
})
