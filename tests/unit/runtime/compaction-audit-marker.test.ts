/** The compaction marker says "audited" only when the compacted rows were archived. */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentNetworks } from '../../../src/main/services/agent-network'
import { createHeadlessAgent, MockLLMProvider } from '../../../src/main/runtime/headless'
import type { AuditConfig } from '../../../src/shared/types/adf-v02.types'

const audit = (loop: boolean): AuditConfig => ({ loop, inbox: false, outbox: false, files: false })

let dir: string
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('compaction marker', () => {
  it.each([
    ['context.audit off, audit on', audit(false), audit(true), false],
    ['context.audit on, audit off', audit(true), audit(false), true],
    ['only audit, on', undefined, audit(true), true],
    ['neither', undefined, undefined, false],
  ])('%s', async (_name, inContext, topLevel, archived) => {
    dir = mkdtempSync(join(tmpdir(), 'adf-compaction-marker-'))
    const agent = createHeadlessAgent({ networks: new AgentNetworks(), filePath: join(dir, 'a.adf'), name: 'a', provider: new MockLLMProvider() })
    try {
      const config = agent.workspace.getAgentConfig()
      config.context.audit = inContext
      config.audit = topLevel
      agent.workspace.setAgentConfig(config)
      agent.executor.updateConfig(agent.workspace.getAgentConfig())
      agent.session.addMessage({ role: 'user', content: [{ type: 'text', text: 'hello' }] })
      agent.session.flushToLoop()
      expect(await agent.executor.compactNow('test')).toEqual({ success: true })
      const marker = agent.workspace.getLoop().map(e => JSON.stringify(e.content_json)).find(t => t.includes('[Loop Compacted'))!
      expect(agent.workspace.listAudits().length > 0).toBe(archived)
      expect(marker.includes('[Loop Compacted, audited]')).toBe(archived)
    } finally {
      agent.dispose()
    }
  })
})
