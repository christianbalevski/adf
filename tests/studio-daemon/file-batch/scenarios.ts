import { expect } from 'vitest'
import { IPC } from '../../../src/shared/constants/ipc-channels'
import { hashOf, storedFiles } from '../harness/checks'
import { openAgent } from '../harness/renderer'
import type { Scenario } from '../harness/scenario'

/**
 * Atomic multi-file writes of the open agent (DOC_WRITE_INTERNAL_FILES):
 * the skill browser's install path.
 *
 * - a batch names the file it means; another open file writes nothing;
 * - every file carries mustNotExist or the revision read; one stale or
 *   existing path refuses the whole batch and leaves every file as it was;
 * - binary bytes arrive exactly, and a binary read carries its revision;
 * - a malformed batch (traversal, no precondition) is refused before any write.
 */

type Revisioned = { revision: number }

const MANIFEST = '---\nname: alpha\ndescription: Does alpha.\n---\n\n# Alpha\n'
const MANIFEST_V2 = MANIFEST.replace('# Alpha', '# Alpha v2')
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10]).toString('base64')

export const fileBatchScenario: Scenario = {
  name: 'skills-file-batch',
  description:
    'Install a package as one batch into agent-1; a batch naming agent-1 while agent-2 is open writes nothing; reinstall over revisions read before and after the switch; a stale revision and an existing path refuse the whole batch; malformed batches are refused.',
  fixtures: [{ name: 'agent-1' }, { name: 'agent-2' }],
  quietMs: 800,
  llm: () => ({ text: 'ok' }),
  async run(ctx) {
    const one = ctx.agent('agent-1').filePath
    const two = ctx.agent('agent-2').filePath
    const [ref, logo, manifest] = ['skills/alpha/ref.md', 'skills/alpha/assets/logo.png', 'skills/alpha/SKILL.md']
    const write = (files: unknown[]) => [IPC.DOC_WRITE_INTERNAL_FILES, { expectFilePath: one, files }] as const
    const read = (path: string) => ctx.invoke<Revisioned>(IPC.DOC_READ_INTERNAL_FILE, { path, binaryContent: path === logo })
    const v2 = (base: Revisioned[]) => write([
      { path: ref, content: '# ref v2', baseRevision: base[0].revision },
      { path: logo, contentBase64: PNG, baseRevision: base[1].revision },
      { path: manifest, content: MANIFEST_V2, baseRevision: base[2].revision },
    ])
    await openAgent(ctx, one)

    // Fresh install: resources first, SKILL.md last, every path must not exist.
    const { revisions } = await ctx.invoke<{ revisions: Record<string, number> }>(...write([
      { path: ref, content: '# ref v1', mustNotExist: true },
      { path: logo, contentBase64: PNG, mustNotExist: true },
      { path: manifest, content: MANIFEST, mustNotExist: true },
    ]))
    const installed = [await read(ref), await read(logo), await read(manifest)]
    expect(installed).toMatchObject([
      { content: '# ref v1', binary: false, revision: revisions[ref] },
      { content: PNG, binary: true, mimeType: 'image/png', revision: revisions[logo] },
      { content: MANIFEST, binary: false, revision: revisions[manifest] },
    ])

    // The same create again: SKILL.md exists, so nothing at all is written.
    expect(await ctx.refused(...write([
      { path: 'skills/alpha/new.md', content: 'new', mustNotExist: true },
      { path: manifest, content: MANIFEST, mustNotExist: true },
    ]))).toMatchObject({ success: false, code: 'stale_revision', path: manifest })

    // Another agent in the foreground: a batch naming agent-1 writes to neither.
    // First the hint that the install changed the open agent's files (250 ms
    // later, for the open file only).
    await ctx.waitForPush(IPC.WORKSPACE_DATA_CHANGED, 'the installed files are signalled', (p) => (p as { scope?: string }).scope === 'files')
    await openAgent(ctx, two)
    expect(await ctx.refused(...write([{ path: 'skills/alpha/elsewhere.md', content: 'x', mustNotExist: true }])))
      .toMatchObject({ code: 'agent_changed', error: 'The open agent changed — nothing was written.' })

    // Back on agent-1: closing the file ended the revisions read before the switch.
    await openAgent(ctx, one)
    expect(await ctx.refused(...v2(installed))).toMatchObject({ success: false, code: 'stale_revision', path: ref })
    // Reinstall over the revisions read now.
    const current = [await read(ref), await read(logo), await read(manifest)]
    expect(current).toMatchObject([{ content: '# ref v1' }, { content: PNG }, { content: MANIFEST }])
    await ctx.invoke(...v2(current))
    // The same revisions again are stale: refused, v2 stays.
    expect(await ctx.refused(...write([
      { path: ref, content: '# ref v3', baseRevision: current[0].revision },
      { path: manifest, content: MANIFEST, baseRevision: current[2].revision },
    ]))).toMatchObject({ success: false, code: 'stale_revision', path: ref })

    // Malformed: traversal, and a file with no precondition.
    expect(await ctx.refused(...write([{ path: 'skills/../x.md', content: 'x', mustNotExist: true }]))).toMatchObject({ code: 'bad_request', path: 'skills/../x.md' })
    expect(await ctx.refused(...write([{ path: 'skills/alpha/y.md', content: 'y' }]))).toMatchObject({ code: 'bad_request', path: 'skills/alpha/y.md' })
  },
  check(run) {
    const installed = Object.fromEntries(Object.entries(storedFiles(run, 'agent-1')).filter(([path]) => path.startsWith('skills/')))
    expect(installed).toEqual({
      'skills/alpha/ref.md': hashOf('# ref v2'),
      'skills/alpha/assets/logo.png': hashOf(Buffer.from(PNG, 'base64')),
      'skills/alpha/SKILL.md': hashOf(MANIFEST_V2),
    })
    expect(Object.keys(storedFiles(run, 'agent-2')).filter((path) => path.startsWith('skills/'))).toEqual([])
  },
}

export const FILE_BATCH_SCENARIOS: readonly Scenario[] = [fileBatchScenario]
