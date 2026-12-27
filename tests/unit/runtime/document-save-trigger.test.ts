/** One save of the document is one file change, under the path the document is stored at. */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentNetworks } from '../../../src/main/services/agent-network'
import { createHeadlessAgent, MockLLMProvider } from '../../../src/main/runtime/headless'
import { RuntimeService } from '../../../src/main/runtime/runtime-service'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { TriggerEvaluator } from '../../../src/main/runtime/trigger-evaluator'
import type { AdfEventDispatch } from '../../../src/shared/types/adf-event.types'

/** The service does not expose the evaluator of an agent. */
const evaluatorOf = (runtime: RuntimeService, id: string) =>
  (runtime as unknown as { requireAgent(id: string): { agent: { triggerEvaluator: TriggerEvaluator } } }).requireAgent(id).agent.triggerEvaluator

let dir: string
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('setAgentDocument', () => {
  it.each([
    ['README.md', '*.md'], ['README.md', 'README.md'], ['README.md', 'document.md'],
    ['document.md', '*.md'], ['document.md', 'README.md'], ['document.md', 'document.md'],
  ])('fires on_file_change once for a document stored as %s and the filter %s', async (path, watch) => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'adf-document-save-')))
    const filePath = join(dir, 'a.adf')
    const seed = createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'a', provider: new MockLLMProvider() })
    const config = seed.workspace.getAgentConfig()
    config.triggers.on_file_change = { enabled: true, targets: [{ scope: 'system', lambda: 'lib/x.ts:run', filter: { watch } }] }
    seed.workspace.setAgentConfig(config)
    if (path !== 'README.md') seed.workspace.getDatabase().renameFile('README.md', path)
    expect(seed.workspace.getDocumentPath()).toBe(path)
    seed.dispose()

    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false, providerFactory: () => new MockLLMProvider() })
    const { id } = await runtime.loadAgent(filePath)
    try {
      const fired: Array<{ path: string; diff: string | null }> = []
      evaluatorOf(runtime, id).on('trigger', (d: AdfEventDispatch) => {
        if (d.event.type === 'file_change') fired.push(d.event.data as { path: string; diff: string | null })
      })
      runtime.setAgentDocument(id, 'new text\n')
      expect(fired).toMatchObject([{ path, diff: expect.stringContaining('+new text') }])
    } finally {
      await runtime.unloadAgent(id, { mode: 'immediate' })
    }
  })
})

it.each([['document.md', 'notes/README.md'], ['README.md', 'notes/document.md'], ['README.md', 'document.md']])('the filter %s does not match %s, which is not the document', (watch, path) => {
  dir = mkdtempSync(join(tmpdir(), 'adf-document-watch-'))
  const workspace = AdfWorkspace.create(join(dir, 'a.adf'), { name: 'a' })
  const config = workspace.getAgentConfig()
  config.triggers.on_file_change = { enabled: true, targets: [{ scope: 'agent', filter: { watch } }] }
  const evaluator = new TriggerEvaluator(config)
  evaluator.setWorkspace(workspace)
  const fired: unknown[] = []
  evaluator.on('trigger', d => fired.push(d))
  try {
    evaluator.onFileChange(path, 'modified', 'new', 'old', { source: 'system:studio' })
    expect(fired).toEqual([])
    evaluator.onFileChange('README.md', 'modified', 'new', 'old', { source: 'system:studio' })
    expect(fired).toHaveLength(1)
  } finally {
    evaluator.dispose()
    workspace.close()
  }
})
