/**
 * The agent cannot borrow the owner's authority by choosing when authorized
 * code runs.
 *
 * Reported path: the owner authorizes a code file; the agent sets a
 * system-scope timer (sys_set_timer is on and unrestricted by default) whose
 * lambda is that file; the timer fires and the code calls restricted tools
 * with no prompt. A call that runs or schedules authorized code is now the
 * owner's to approve, on every agent path: the loop (HIL), the agent's
 * unauthorized code (refused) and its shell (HIL). Ordinary timers are
 * unaffected.
 */

import { AgentNetworks } from '../../../src/main/services/agent-network'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { AgentRuntimeBuilder } from '../../../src/main/runtime/agent-runtime-builder'
import { AdfCallHandler } from '../../../src/main/runtime/adf-call-handler'
import { withAuthorization } from '../../../src/main/runtime/authorization-context'
import { authorizedCodeIn } from '../../../src/main/runtime/authorized-code-binding'
import { SystemScopeHandler } from '../../../src/main/runtime/system-scope-handler'
import { createHeadlessAgent, MockLLMProvider } from '../../../src/main/runtime/headless'
import { ShellTool } from '../../../src/main/tools/shell/shell.tool'
import { createDispatch, createEvent } from '../../../src/shared/types/adf-event.types'
import { CODE_EXECUTION_DEFAULTS } from '../../../src/shared/types/adf-v02.types'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'
import type { CreateMessageOptions, LLMProvider } from '../../../src/main/providers/provider.interface'
import type { LLMResponse } from '../../../src/shared/types/provider.types'

const ADMIN = 'lib/admin.ts'
const adminTimer = {
  schedule: { type: 'delay', delay_ms: 60_000 },
  scope: ['system'],
  lambda: `${ADMIN}:run`,
}

describe('authorizedCodeIn', () => {
  const ws = { isFileAuthorized: (p: string) => p === ADMIN || p === 'jobs/admin.sh' }

  it('names the authorized file each code-running input points at', () => {
    expect(authorizedCodeIn('sys_lambda', { source: `${ADMIN}:run` }, ws)).toBe(ADMIN)
    expect(authorizedCodeIn('sys_lambda', { source: ADMIN }, ws)).toBe(ADMIN)
    expect(authorizedCodeIn('sys_set_timer', adminTimer, ws)).toBe(ADMIN)
    expect(authorizedCodeIn('sys_set_timer', { ...adminTimer, lambda: './jobs/admin.sh' }, ws)).toBe('jobs/admin.sh')
    expect(authorizedCodeIn('ws_connect', { url: 'wss://example.test', lambda: `${ADMIN}:onEvent` }, ws)).toBe(ADMIN)
  })

  it('is null for unauthorized code, no code, and tools that run none', () => {
    expect(authorizedCodeIn('sys_set_timer', { ...adminTimer, lambda: 'lib/mine.ts:run' }, ws)).toBeNull()
    expect(authorizedCodeIn('sys_set_timer', { schedule: adminTimer.schedule, scope: ['agent'], payload: 'wake' }, ws)).toBeNull()
    expect(authorizedCodeIn('fs_read', { path: ADMIN }, ws)).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// The loop: the reported path, end to end through a real agent.
// ---------------------------------------------------------------------------

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows file locks */ }
  }
})

/** Serves one tool_use, then ends the turn; records the tool result it got. */
class ScriptedProvider implements LLMProvider {
  readonly name = 'scripted'
  readonly modelId = 'scripted-v1'
  results: unknown[] = []
  private calls = 0
  constructor(private tool: string, private input: Record<string, unknown>) {}
  async createMessage(opts: CreateMessageOptions): Promise<LLMResponse> {
    this.calls++
    if (this.calls === 1) {
      return {
        id: 'r1',
        content: [{ type: 'tool_use', id: 'toolu_1', name: this.tool, input: this.input }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 1, output_tokens: 1 },
      }
    }
    this.results.push(opts.messages[opts.messages.length - 1]?.content)
    return { id: `r${this.calls}`, content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }
  }
  async validateConfig(): Promise<{ valid: boolean }> { return { valid: true } }
}

const chat = () => createDispatch(
  createEvent({
    type: 'chat',
    source: 'test',
    data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text: 'go' }], created_at: Date.now() } },
  }),
  { scope: 'agent' },
)

async function agentWith(provider: LLMProvider) {
  const dir = mkdtempSync(join(tmpdir(), 'adf-authorized-binding-'))
  dirs.push(dir)
  const filePath = join(dir, 'agent-1.adf')
  createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'agent-1', provider: new MockLLMProvider() }).dispose()
  const workspace = AdfWorkspace.open(filePath)
  // The owner authorizes a file that calls a restricted tool.
  workspace.writeFile(ADMIN, 'async function run() { await adf.sys_update_config({ path: "limits.max_loop_messages", value: 1 }) }')
  workspace.setFileAuthorized(ADMIN, true)
  workspace.writeFile('lib/mine.ts', 'async function run() {}')
  const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks() }).build({ workspace, filePath, config: workspace.getAgentConfig(), provider })
  return { workspace, agent }
}

async function pendingApproval(agent: { executor: { getPendingApprovals(): Array<{ requestId: string; name: string; canAlwaysApprove: boolean }> } }) {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    const [pending] = agent.executor.getPendingApprovals()
    if (pending) return pending
    await new Promise(r => setTimeout(r, 10))
  }
  throw new Error('no approval was requested')
}

describe('the loop sets a system timer on authorized code', () => {
  it('sys_set_timer is unrestricted by default, so the gate is the authorized lambda', async () => {
    const { workspace, agent } = await agentWith(new ScriptedProvider('say', { text: 'hi' }))
    try {
      const decl = workspace.getAgentConfig().tools.find(t => t.name === 'sys_set_timer')
      expect(decl).toMatchObject({ enabled: true })
      expect(decl?.restricted).toBeFalsy()
    } finally {
      await agent.disposeAsync()
    }
  })

  it('asks the owner first; a rejection sets no timer', async () => {
    const provider = new ScriptedProvider('sys_set_timer', adminTimer)
    const { workspace, agent } = await agentWith(provider)
    try {
      const turn = agent.executor.executeTurn(chat())
      const pending = await pendingApproval(agent)
      expect(pending.name).toBe('sys_set_timer')
      // "Always approve" would unrestrict the tool and fix nothing.
      expect(pending.canAlwaysApprove).toBe(false)
      expect(workspace.getTimers()).toHaveLength(0)

      agent.executor.resolveHilTask(pending.requestId, false)
      await turn
      expect(workspace.getTimers()).toHaveLength(0)
      expect(JSON.stringify(provider.results[0])).toContain('rejected by authorizer')
    } finally {
      await agent.disposeAsync()
    }
  })

  it('an approved timer is set', async () => {
    const { workspace, agent } = await agentWith(new ScriptedProvider('sys_set_timer', adminTimer))
    try {
      const turn = agent.executor.executeTurn(chat())
      agent.executor.resolveHilTask((await pendingApproval(agent)).requestId, true)
      await turn
      expect(workspace.getTimers().map(t => t.lambda)).toEqual([`${ADMIN}:run`])
    } finally {
      await agent.disposeAsync()
    }
  })

  it('the shell\'s approval for authorized code withholds "Always approve" too', async () => {
    const { agent } = await agentWith(new ScriptedProvider('say', { text: 'hi' }))
    try {
      // What assemble-agent sends for `at ... lib/admin.ts:run` in adf_shell.
      const approval = agent.executor.requestApproval('sys_set_timer', { ...adminTimer, command: 'at --delay 1m --scope system lib/admin.ts:run' })
      const pending = await pendingApproval(agent)
      expect(pending.canAlwaysApprove).toBe(false)
      agent.executor.resolveHilTask(pending.requestId, false)
      expect(await approval).toBe(false)
    } finally {
      await agent.disposeAsync()
    }
  })

  it('moving an authorized file onto a path a timer names deauthorizes it', async () => {
    // Set a timer on a path that holds nothing (no prompt), then move the
    // owner's file there: the timer must not run it with authority.
    const { workspace, agent } = await agentWith(new ScriptedProvider('sys_set_timer', { ...adminTimer, lambda: 'lib/x.ts:run' }))
    try {
      await agent.executor.executeTurn(chat())
      expect(workspace.getTimers().map(t => t.lambda)).toEqual(['lib/x.ts:run'])
      expect(workspace.renameInternalFile(ADMIN, 'lib/x.ts')).toBe(true)
      expect(workspace.isFileAuthorized('lib/x.ts')).toBe(false)
    } finally {
      await agent.disposeAsync()
    }
  })

  it('a timer on the agent\'s own code needs no approval', async () => {
    const { workspace, agent } = await agentWith(new ScriptedProvider('sys_set_timer', { ...adminTimer, lambda: 'lib/mine.ts:run' }))
    try {
      await agent.executor.executeTurn(chat())
      expect(agent.executor.getPendingApprovals()).toHaveLength(0)
      expect(workspace.getTimers().map(t => t.lambda)).toEqual(['lib/mine.ts:run'])
    } finally {
      await agent.disposeAsync()
    }
  })
})

// ---------------------------------------------------------------------------
// The agent's code: no one to ask, so refused.
// ---------------------------------------------------------------------------

describe('code sets a timer on authorized code', () => {
  function handler() {
    const executed: string[] = []
    const registry = {
      get: (name: string) => ({ name }),
      executeTool: async (name: string) => { executed.push(name); return { content: 'ok', isError: false } },
    }
    const workspace = { insertLog: () => {}, isFileAuthorized: (p: string) => p === ADMIN, getLoopName: () => 'main' }
    const config = {
      name: 'agent-1',
      tools: [{ name: 'sys_set_timer', enabled: true, visible: true }],
      code_execution: { ...CODE_EXECUTION_DEFAULTS },
    } as unknown as AgentConfig
    const h = new AdfCallHandler({ networks: new AgentNetworks(), toolRegistry: registry as never, workspace: workspace as never, config, provider: {} as never })
    return { h, executed }
  }

  it('unauthorized code is refused, in either form', async () => {
    const { h, executed } = handler()
    for (const args of [adminTimer, { ...adminTimer, _async: true }]) {
      const result = await withAuthorization(false, () => h.handleCall('sys_set_timer', { ...args }))
      expect(result.errorCode).toBe('REQUIRES_AUTHORIZED_CALLER')
      expect(result.error).toContain(ADMIN)
    }
    expect(executed).toEqual([])
  })

  it('authorized code, and unauthorized code on its own lambda, go ahead', async () => {
    const { h, executed } = handler()
    expect((await withAuthorization(true, () => h.handleCall('sys_set_timer', { ...adminTimer }))).error).toBeUndefined()
    expect((await withAuthorization(false, () => h.handleCall('sys_set_timer', { ...adminTimer, lambda: 'lib/mine.ts:run' }))).error).toBeUndefined()
    expect(executed).toEqual(['sys_set_timer', 'sys_set_timer'])
  })
})

// ---------------------------------------------------------------------------
// The agent's shell: asks the owner, like any restricted call.
// ---------------------------------------------------------------------------

describe('the shell runs or schedules authorized code', () => {
  function shell(approve: (tool: string) => boolean) {
    const vfs: Record<string, { content: string; authorized?: boolean }> = {
      [ADMIN]: { content: 'x', authorized: true },
      'jobs/admin.sh': { content: './lib/admin.ts\n', authorized: true },
    }
    const executed: string[] = []
    const asked: string[] = []
    const inputs: Array<Record<string, unknown> | undefined> = []
    const registry: any = {
      executeTool: vi.fn(async (name: string, input: any) => {
        executed.push(name)
        if (name === 'fs_read') {
          const f = vfs[input.path]
          return f
            ? { content: JSON.stringify({ path: input.path, content: f.content, mime_type: 'text/plain', size: f.content.length }), isError: false }
            : { content: 'nf', isError: true }
        }
        return { content: 'ok', isError: false }
      }),
      get: () => undefined,
      getAll: () => [],
    }
    const workspace: any = {
      insertLog: () => {}, insertTask: () => {}, listFiles: () => [],
      readFile: (p: string) => vfs[p]?.content ?? null,
      isFileAuthorized: (p: string) => !!vfs[p]?.authorized,
      getFileProtection: () => 'none',
    }
    const config: any = {
      name: 'agent-1',
      tools: ['adf_shell', 'fs_read', 'sys_lambda', 'sys_set_timer'].map(name => ({ name, enabled: true })),
      limits: { execution_timeout_ms: 5000 },
    }
    const tool = new ShellTool(registry, workspace, config, null)
    tool.onApprovalRequired = async (t, _command, input) => { asked.push(t); inputs.push(input); return approve(t) }
    const run = async (command: string) => JSON.parse((await tool.execute({ command }, workspace)).content as string)
    return { run, executed, asked, inputs }
  }

  it.each([
    ['at', `at --delay 1m --scope system ${ADMIN}:run`],
    ['adf', `adf sys_set_timer '${JSON.stringify(adminTimer)}'`],
  ])('a timer through %s asks, showing the lambda; a rejection sets none', async (_label, command) => {
    const { run, executed, asked, inputs } = shell(() => false)
    const r = await run(command)
    expect(asked).toEqual(['sys_set_timer'])
    expect(inputs[0]).toMatchObject({ lambda: `${ADMIN}:run` })
    expect(r.exit_code).not.toBe(0)
    expect(executed).not.toContain('sys_set_timer')
  })

  it('running an authorized script asks once; what it runs is not asked again', async () => {
    const { run, executed, asked, inputs } = shell(() => true)
    const r = await run('./jobs/admin.sh')
    expect(r.exit_code).toBe(0)
    expect(asked).toEqual(['sys_lambda'])
    expect(inputs[0]).toEqual({ source: 'jobs/admin.sh' })
    expect(executed).toContain('sys_lambda')
  })

  it('a rejected authorized script does not run', async () => {
    const { run, executed } = shell(() => false)
    const r = await run('./jobs/admin.sh')
    expect(r.exit_code).toBe(130)
    expect(executed).not.toContain('sys_lambda')
  })

  it('the agent\'s own code runs without asking', async () => {
    const { run, asked } = shell(() => false)
    expect((await run('at --delay 1m --scope system lib/mine.ts:run')).exit_code).toBe(0)
    expect(asked).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// System scope: a lambda target keeps its authority; a command cannot ask.
// ---------------------------------------------------------------------------

describe('system-scope dispatch of an authorized script', () => {
  function system() {
    const vfs: Record<string, string> = { 'jobs/admin.sh': 'rm target.txt\n' }
    const calls: Array<{ name: string; input: any }> = []
    const logs: string[] = []
    const registry: any = {
      executeTool: vi.fn(async (name: string, input: any) => {
        calls.push({ name, input })
        if (name === 'fs_read') {
          const content = vfs[input.path]
          return content === undefined ? { content: 'nf', isError: true } : { content: JSON.stringify({ path: input.path, content }), isError: false }
        }
        return { content: '{}', isError: false }
      }),
      get: () => undefined,
    }
    const workspace: any = {
      getAgentConfig: () => ({ name: 'agent-1', tools: [{ name: 'fs_read', enabled: true }, { name: 'fs_delete', enabled: true, restricted: true }], limits: {} }),
      insertLog: (_l: string, _o: string, _e: string | null, _t: string | null, message: string) => { logs.push(message) },
      readFile: (p: string) => vfs[p] ?? null,
      isFileAuthorized: (p: string) => p === 'jobs/admin.sh',
    }
    const callHandler: any = {
      getToolRegistry: () => registry,
      setAuthorizationContext: () => {},
      getAuthorizationContext: () => false,
      getEnabledToolNames: () => ['fs_read'],
      getHilToolNames: () => [],
    }
    const handler = new SystemScopeHandler(workspace, {} as never, callHandler, 'agent-1')
    const event = createEvent({ type: 'timer' as const, source: 'system', data: { timer: { id: 1, payload: null } } as any })
    return { handler, event, calls, logs }
  }

  it('a lambda target runs it with its authority', async () => {
    const { handler, event, calls } = system()
    await handler.execute(createDispatch(event, { scope: 'system' as any, lambda: 'jobs/admin.sh' }))
    expect(calls.find(c => c.name === 'fs_delete')?.input._authorized).toBe(true)
  })

  it('a command that is just the script runs it with its authority', async () => {
    const { handler, event, calls } = system()
    await handler.execute(createDispatch(event, { scope: 'system' as any, command: './jobs/admin.sh' }))
    expect(calls.find(c => c.name === 'fs_delete')?.input._authorized).toBe(true)
  })

  it('a command that does more cannot ask, so the authorized script is refused', async () => {
    const { handler, event, calls, logs } = system()
    await handler.execute(createDispatch(event, { scope: 'system' as any, command: 'echo hi; ./jobs/admin.sh' }))
    expect(calls.some(c => c.name === 'fs_delete')).toBe(false)
    expect(logs.some(m => m.includes('just the script'))).toBe(true)
  })
})
