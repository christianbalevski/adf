import { describe, expect, it, vi } from 'vitest'
import { ShellTool } from '../../../src/main/tools/shell/shell.tool'
import type { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import type { ToolRegistry } from '../../../src/main/tools/tool-registry'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'

/** The gate at the tool call: what a command does is checked, not only what its text shows. */
function harness(o: {
  vfs?: Record<string, string>
  authorized?: string[]
  disabled?: string[]
  restricted?: string[]
  approve?: boolean | null
  codeExecution?: Record<string, unknown>
  identity?: Record<string, string>
  servers?: Array<{ name: string; restricted?: boolean }>
} = {}) {
  const vfs: Record<string, string> = { ...o.vfs }
  const calls: Array<[string, Record<string, string>]> = []
  const asked: string[] = []
  const registry = {
    get: (name: string) => name === 'mcp_box_run' ? { toProviderFormat: () => ({ input_schema: {} }) } : undefined,
    getAll: () => [],
    executeTool: vi.fn(async (name: string, input: Record<string, string>) => {
      calls.push([name, input])
      if (name === 'fs_read') {
        const content = vfs[input.path]
        if (content === undefined) return { content: 'not found', isError: true }
        return { content: JSON.stringify({ path: input.path, content, mime_type: 'text/plain', size: content.length }), isError: false }
      }
      if (name === 'fs_write') vfs[input.path] = input.content
      return { content: name === 'sys_fetch' ? JSON.stringify({ status: 200, headers: {}, body: 'BODY' }) : '{}', isError: false }
    }),
  } as unknown as ToolRegistry
  const workspace = {
    insertLog: () => {},
    listFiles: () => Object.keys(vfs).map(path => ({ path, mime_type: 'text/plain' })),
    readFile: (p: string) => vfs[p] ?? null,
    isFileAuthorized: (p: string) => !!o.authorized?.includes(p),
    getFileProtection: () => 'none',
    getIdentityForCode: (p: string) => o.identity?.[p] ?? null,
  } as unknown as AdfWorkspace
  const names = ['adf_shell', 'fs_read', 'fs_write', 'fs_delete', 'sys_lambda', 'sys_fetch', 'msg_send', 'msg_list', 'msg_read', 'agent_discover', 'mcp_box_run']
  const config = {
    name: 'agent-1',
    tools: names.map(name => ({ name, enabled: !o.disabled?.includes(name), ...(o.restricted?.includes(name) ? { restricted: true } : {}) })),
    limits: { execution_timeout_ms: 5000 },
    mcp: { servers: o.servers ?? [] },
    ...(o.codeExecution ? { code_execution: o.codeExecution } : {}),
  } as unknown as AgentConfig
  const shell = new ShellTool(registry, workspace, config, null)
  if (o.approve !== null) shell.onApprovalRequired = async tool => { asked.push(tool); return o.approve ?? true }
  const run = async (command: string) => JSON.parse((await shell.execute({ command }, workspace)).content as string)
  return { run, calls, asked, vfs, ran: () => calls.map(c => c[0]) }
}

describe('xargs passes input as data', () => {
  it.each(['$(rm keep.txt)', '`rm keep.txt`', '"; rm keep.txt; echo "', '$HOME', "it's", 'a | rm keep.txt'])('-I: %s', async (line) => {
    const h = harness({ vfs: { 'in.txt': line + '\n', 'keep.txt': 'x' } })
    const r = await h.run('cat in.txt | xargs -I {} echo "got {}"')
    expect(r.stdout.trim()).toBe(`got ${line}`)
    expect(h.ran()).not.toContain('fs_delete')
  })

  it('-I still runs once per line, and the command word is one word', async () => {
    const h = harness({ vfs: { 'in.txt': 'a.txt\nb c.txt\n' } })
    await h.run('cat in.txt | xargs -I {} rm {}')
    expect(h.calls.filter(c => c[0] === 'fs_delete').map(c => c[1].path)).toEqual(['a.txt', 'b c.txt'])
    const h2 = harness({ vfs: { 'in.txt': 'x\n' } })
    const r = await h2.run('cat in.txt | xargs "echo a; rm"')
    expect(r.exit_code).toBe(127)
    expect(h2.ran()).not.toContain('fs_delete')
  })
})

describe('tools are checked when they are called', () => {
  const FILES = { 'job.ts': '', 'job.sh': 'echo hi\n', 'a.txt': 'needle\n', 'b.txt': 'needle\n' }
  const CASES: Array<[string, string]> = [
    ['./job.ts', 'sys_lambda'],
    ['./job.sh', 'fs_read'],
    ['grep needle a.txt', 'fs_read'],
    ['grep -r needle', 'fs_read'],
    ['curl --o out.txt https://box-1.example', 'fs_write'],
    ['F=send; echo hi | msg did:key:x --address http://box-1.example', 'msg_send'],
    ['F=--list; msg $F', 'msg_list'],
    ['F=-o; curl $F out.txt https://box-1.example', 'fs_write'],
  ]

  it.each(CASES)('%s: disabled %s exits 126', async (command, tool) => {
    const h = harness({ vfs: FILES, disabled: [tool] })
    const r = await h.run(command)
    expect(r).toMatchObject({ exit_code: 126, stderr: expect.stringContaining(`${tool} is disabled`) })
    expect(h.ran()).not.toContain(tool)
    expect(h.asked).toEqual([])
  })

  it.each(CASES)('%s: restricted %s asks once, and 130 when refused', async (command, tool) => {
    const yes = harness({ vfs: FILES, restricted: [tool] })
    expect((await yes.run(command)).exit_code).toBe(0)
    expect(yes.asked).toEqual([tool])
    expect(yes.ran()).toContain(tool)

    const no = harness({ vfs: FILES, restricted: [tool], approve: false })
    expect((await no.run(command)).exit_code).toBe(130)
    expect(no.asked).toEqual([tool])
    expect(no.ran()).not.toContain(tool)

    const nobody = harness({ vfs: FILES, restricted: [tool], approve: null })
    expect((await nobody.run(command)).exit_code).toBe(130)
  })

  it.each([...CASES.map(c => c[0]), 'cat a.txt | tee c.txt', 'mcp box run', 'echo a.txt | xargs cat'])('%s: no question for enabled tools', async (command) => {
    const h = harness({ vfs: FILES })
    expect((await h.run(command)).exit_code).toBe(0)
    expect(h.asked).toEqual([])
  })

  it.each([
    ['rm a.txt b.txt', 'fs_delete'],
    ['mcp box run', 'mcp_box_run'],
    ["adf fs_read '{\"path\":\"a.txt\"}'", 'fs_read'],
    ['cat a.txt b.txt > c.txt', 'fs_read'],
    ['echo a.txt b.txt | xargs cat', 'fs_read'],
  ])('%s: one approval covers the command', async (command, tool) => {
    const h = harness({ vfs: FILES, restricted: [tool] })
    expect((await h.run(command)).exit_code).toBe(0)
    expect(h.asked).toEqual([tool])
  })

  it('an authorized script keeps its authority', async () => {
    const h = harness({ vfs: { ...FILES, 'job.sh': 'grep needle a.txt\n./job.ts\n' }, authorized: ['job.sh'], disabled: ['sys_lambda'], restricted: ['fs_delete'] })
    expect((await h.run('./job.sh')).exit_code).toBe(0)
    expect(h.asked).toEqual(['sys_lambda']) // the existing question about the authorized file
    expect(h.ran()).toContain('sys_lambda')
  })
})

describe('identity values as shell variables', () => {
  const identity = { api_key: 'SECRET' }
  const echo = async (o: Parameters<typeof harness>[0], command = 'echo "[$API_KEY]"') =>
    (await harness({ identity, ...o }).run(command)).stdout.trim()

  it('resolve by default', async () => {
    expect(await echo({})).toBe('[SECRET]')
    expect(await echo({ codeExecution: { get_identity: true } })).toBe('[SECRET]')
  })

  it('do not when get_identity is off', async () => {
    expect(await echo({ codeExecution: { get_identity: false } })).toBe('[]')
    expect(await echo({ codeExecution: { get_identity: false } }, 'echo "[${API_KEY:-none}]"')).toBe('[none]')
  })

  it('resolve only in an authorized script when get_identity is restricted', async () => {
    const codeExecution = { get_identity: true, restricted_methods: ['get_identity'] }
    expect(await echo({ codeExecution })).toBe('[]')
    const vfs = { 'outer.sh': 'echo "[$API_KEY]"\n./inner.sh\n', 'inner.sh': 'echo "[$API_KEY]"\n' }
    expect(await echo({ codeExecution, vfs, authorized: ['outer.sh'] }, './outer.sh')).toBe('[SECRET]\n\n[]')
    expect(await echo({ codeExecution, vfs }, './outer.sh')).toBe('[]\n\n[]')
  })
})
