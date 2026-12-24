import { expect } from 'vitest'
import { IPC } from '../../../src/shared/constants/ipc-channels'
import { agentEvents, hashOf, storedConfig, storedFiles } from '../harness/checks'
import { isEvent, isState, openAgent } from '../harness/renderer'
import type { Scenario } from '../harness/scenario'

/**
 * Write conflicts. Studio's editors save with the revision they last
 * saw (preload `writeInternalFile(path, content, { baseRevision })`,
 * `setDocument(content, { baseRevision })`, `setAgentConfig(config,
 * { baseRevision })`); a save over a revision someone else replaced answers
 * `{ success: false, conflict }` naming the writer, and the editor offers
 * Reload or Keep mine (a save with the conflict's revision as its base).
 * A save without a base still replaces whatever is there.
 */

type Revisioned = { revision: number }

export const writeConflictsScenario: Scenario = {
  name: 'write-conflicts',
  description:
    'Studio saves note.md and the document, the agent then rewrites both in a turn; Studio\'s next saves over the revisions it saw are refused naming the agent, and Keep mine saves over the current revision. A save without a base replaces as before.',
  fixtures: [{ name: 'agent-1' }],
  quietMs: 1000,
  llm: (req) => {
    if (req.isPreflight) return { text: 'ok' }
    const toolResults = req.messages.filter((m) => m.role === 'tool').length
    if (toolResults === 0) return { toolCalls: [{ name: 'fs_write', arguments: { mode: 'write', path: 'note.md', content: 'from agent-1' } }] }
    if (toolResults === 1) return { toolCalls: [{ name: 'fs_write', arguments: { mode: 'write', path: 'README.md', content: '# Rewritten by agent-1' } }] }
    return { text: 'Rewrote both.' }
  },
  async run(ctx) {
    const { filePath } = ctx.agent('agent-1')
    const { batch } = await openAgent(ctx, filePath)

    // The editor's first save of a new file, then a read: both carry the revision.
    const saved = await ctx.invoke<Revisioned>(IPC.DOC_WRITE_INTERNAL_FILE, { path: 'note.md', content: 'from Studio' })
    expect(await ctx.invoke(IPC.DOC_READ_INTERNAL_FILE, { path: 'note.md', binaryContent: false })).toMatchObject({ content: 'from Studio', revision: saved.revision })
    const doc = await ctx.invoke<Revisioned>(IPC.DOC_GET_DOCUMENT)

    // The agent rewrites both while the editor holds the revisions it read.
    await ctx.invoke(IPC.AGENT_START, { filePath, hasUserMessage: true })
    await ctx.invoke(IPC.AGENT_INVOKE, { userMessage: 'Rewrite the note and the document.', filePath })
    await ctx.waitForPush(IPC.AGENT_EVENT, 'turn complete', isEvent('turn_complete'))
    await ctx.waitForPush(IPC.AGENT_EVENT, 'back to idle', isState('idle'))

    // Saves over the stale revisions: refused, naming the agent and carrying its text.
    const stale = await ctx.refused<{ conflict: Revisioned }>(IPC.DOC_WRITE_INTERNAL_FILE, { path: 'note.md', content: 'edited in Studio', baseRevision: saved.revision })
    expect(stale).toMatchObject({
      success: false,
      error: 'note.md changed (by the agent) since you loaded it. Reload it, or keep your version.',
      conflict: { resource: 'note.md', writer: { kind: 'agent' }, content: 'from agent-1' },
    })
    expect(await ctx.refused(IPC.DOC_SET_DOCUMENT, { content: '# Edited in Studio', baseRevision: doc.revision })).toMatchObject({
      success: false,
      error: 'The document changed (by the agent) since you loaded it. Reload it, or keep your version.',
      conflict: { resource: 'document', writer: { kind: 'agent' }, content: '# Rewritten by agent-1' },
    })
    expect(await ctx.invoke(IPC.DOC_GET_DOCUMENT)).toMatchObject({ content: '# Rewritten by agent-1' })

    // Keep mine: the save again, over the revision the conflict named.
    await ctx.invoke(IPC.DOC_WRITE_INTERNAL_FILE, { path: 'note.md', content: 'edited in Studio', baseRevision: stale.conflict.revision })
    expect(await ctx.invoke(IPC.DOC_READ_INTERNAL_FILE, { path: 'note.md', binaryContent: false })).toMatchObject({ content: 'edited in Studio' })

    // Config: a save over the batch's revision succeeds; a second one over the same base is refused.
    const config = await ctx.invoke<Record<string, unknown>>(IPC.DOC_GET_AGENT_CONFIG)
    const base = { baseRevision: batch!.configRevision }
    expect(base.baseRevision).toEqual(expect.any(Number))
    await ctx.invoke(IPC.DOC_SET_AGENT_CONFIG, { ...config, description: 'First edit.' }, base)
    expect(await ctx.refused(IPC.DOC_SET_AGENT_CONFIG, { ...config, description: 'Second edit over the old base.' }, base)).toMatchObject({
      success: false,
      error: 'The config changed (by another Studio window) since you loaded it. Reload it, or keep your version.',
      conflict: { resource: 'config', writer: { kind: 'client', client: 'studio' }, config: { description: 'First edit.' } },
    })

    // No base: last write wins.
    await ctx.invoke(IPC.DOC_SET_DOCUMENT, { content: '# Saved without a base' })
    expect(await ctx.invoke(IPC.DOC_GET_DOCUMENT)).toMatchObject({ content: '# Saved without a base' })
    await ctx.invoke(IPC.AGENT_STOP)
  },
  check(run) {
    // The open editors hear of each write the agent made, once.
    expect(agentEvents(run).filter((l) => /^(file|document|result)/.test(l))).toEqual(['file note.md "from agent-1"', 'result fs_write', 'result fs_write', 'document "# Rewritten by agent-1"'])
    expect(storedFiles(run, 'agent-1')).toMatchObject({ 'note.md': hashOf('edited in Studio'), 'README.md': hashOf('# Saved without a base') })
    expect(storedConfig(run, 'agent-1')).toMatchObject({ description: 'First edit.' })
  },
}

export const CONFLICT_SCENARIOS: readonly Scenario[] = [writeConflictsScenario]
