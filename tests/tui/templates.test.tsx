import { AgentNetworks } from '../../src/main/services/agent-network'
import React from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { App } from '../../src/main/tui/app/App'
import { createTheme } from '../../src/main/tui/app/theme'
import { DaemonClient } from '../../src/main/tui/api/client'
import { createTuiStore, type TuiStore } from '../../src/main/tui/state/store'
import { BUILTIN_COMMANDS } from '../../src/main/tui/commands/builtin'
import { computeGrants, copyName, detailLines, nameProblem, reviewLines, sortTemplates, templateTags, type TemplateDetail } from '../../src/main/tui/templates/model'
import { editTemplateConfig, editTemplateInstructions, editTemplateSeedFile } from '../../src/main/tui/templates/ops'
import { reviewLines as folderReviewLines } from '../../src/shared/utils/review-lines'
import { startMockDaemon, type MockDaemon } from './fixtures/mock-daemon'
import { createIdentityFetch, type IdentityMockOptions } from './fixtures/identity-daemon'
import { validConfig } from './fixtures/inspect-daemon'
import { createTemplatesFetch, type TemplatesMock, type TemplatesMockOptions } from './fixtures/templates-daemon'
import { renderTui, settleFor, type RenderedTui } from './fixtures/render'

const KEY = { enter: '\r', esc: '\u001b', down: '\u001b[B', ctrlS: '\u0013' }

let mock: MockDaemon | null = null
let store: TuiStore | null = null
let ui: RenderedTui | null = null

afterEach(async () => {
  ui?.unmount()
  ui = null
  store?.stop()
  store = null
  await mock?.close()
  mock = null
})

async function mount(options: { identity?: IdentityMockOptions; templates?: TemplatesMockOptions; columns?: number; rows?: number } = {}): Promise<{ tui: RenderedTui; tpl: TemplatesMock; store: TuiStore }> {
  mock = await startMockDaemon({ stepMs: 5 })
  const identity = createIdentityFetch(mock, options.identity ?? {})
  const tpl = createTemplatesFetch(options.templates ?? {}, identity.fetch)
  store = createTuiStore({ client: new DaemonClient({ baseUrl: mock.url, fetch: tpl.fetch }) })
  ui = renderTui(<App store={store} theme={createTheme({ mono: true })} />, { columns: options.columns ?? 120, rows: options.rows ?? 34 })
  await store.start()
  return { tui: ui, tpl, store }
}

async function slash(tui: RenderedTui, text: string) {
  store!.actions.prefillPrompt('')
  await tui.waitFor(() => store!.getState().focus === 'input')
  await settleFor(40)
  await tui.type(text)
  await tui.waitFor(text)
  await tui.press(KEY.enter)
}


describe('templates model', () => {
  const t = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, filePath: '', reviewed: true, modifiedAt: 0, hasHistory: false, ...extra })

  it('sorts shipped first in Studio order, then by name; tags; names', () => {
    const sorted = sortTemplates([t('zeta'), t('full-access', { shipped: 'full-access' }), t('alpha'), t('standard', { shipped: 'standard' }), t('sandboxed', { shipped: 'sandboxed' })] as never)
    expect(sorted.map(x => x.id)).toEqual(['standard', 'sandboxed', 'full-access', 'alpha', 'zeta'])
    expect(templateTags(t('standard', { shipped: 'standard', reviewed: false, hasHistory: true }) as never, 'standard').map(x => x.text)).toEqual(['default', 'shipped', 'not reviewed', 'has run'])
    expect(copyName('Research (v2)!')).toBe('Research v2 copy')
    expect(nameProblem('')).toBe('Give the template a name.')
    expect(nameProblem('a/b')).toContain('letters, digits')
    expect(nameProblem('ok name_1-2')).toBeNull()
  })

  it('review lines follow Studio’s review content', () => {
    const lines = reviewLines({
      name: 'Shared find', description: '', computeTier: 'host', autostart: true,
      identity: { agentDid: null, fileOwnerDid: null, ownerIsYou: false, scenario: 'unclaimed', needsClaim: true, sharePasswordSet: false, credentialsLocked: false, filePasswordProtected: false, seedUnavailable: false },
      tools: [{ name: 'sys_code', enabled: true, notable: true }, { name: 'fs_read', enabled: true, notable: false }],
      mcpServers: [{ name: 'gh', runLocation: 'host' }], triggers: [{ type: 'on_inbox', enabled: true, targetCount: 1 }], codeExecution: true,
      messaging: { mode: 'proactive' }, network: { wsConnections: [], serving: null, adapters: ['telegram'] }, security: { tableProtections: [] },
      provider: { configuredId: 'anthropic', modelId: 'm', status: 'missing' },
    }, 200).map(l => l.map(s => s.text).join(''))
    const text = lines.join('\n')
    expect(text).toContain('Shared find  No identity')
    expect(text).toContain('anyone could have made it')
    expect(text).toContain('Host Access')
    expect(text).toContain('! Tools     2 enabled: sys_code')
    expect(text).toContain('gh (host)')
    expect(text).toContain('! Code      Code execution enabled')
    expect(text).toContain('! Channels  telegram')
    expect(text).toContain('Yes, connects on boot')
    expect(text).toContain('Claiming gives this template a fresh identity')
  })

  it('both reviews tell what a claim does to locked credentials', () => {
    const identity = { agentDid: null, fileOwnerDid: null, ownerIsYou: false, scenario: 'foreign', needsClaim: true, sharePasswordSet: false, credentialsLocked: true, filePasswordProtected: false, seedUnavailable: false } as const
    const summary = {
      name: 'a', description: '', computeTier: 'host', autostart: false, identity,
      tools: [], mcpServers: [], triggers: [], codeExecution: false, messaging: { mode: 'proactive' }, network: { wsConnections: [], serving: null, adapters: [] }, security: { tableProtections: [] },
    } satisfies Parameters<typeof reviewLines>[0]
    const texts = (s: Parameters<typeof reviewLines>[0]) => [
      reviewLines(s, 400).map(l => l.map(x => x.text).join('')).join('\n'),
      folderReviewLines({ summary: s } as unknown as Parameters<typeof folderReviewLines>[0]).join('\n'),
    ]
    for (const text of texts(summary)) expect(text).toContain('claiming clears them')
    for (const text of texts({ ...summary, identity: { ...identity, sharePasswordSet: true } })) expect(text).toContain("until you enter the sender's password")
    expect(texts({ ...summary, identity: { ...identity, credentialsLocked: false } }).join()).not.toContain('credentials')
    expect(texts({ ...summary, identity: { ...identity, scenario: 'mine', needsClaim: false } })[1]).not.toContain('Claiming')
  })

  it('review lines list the compute targets when the daemon sends them', () => {
    const summary = {
      name: 'a', description: '', computeTier: 'host', autostart: false,
      identity: { agentDid: null, fileOwnerDid: null, ownerIsYou: false, scenario: 'mine', needsClaim: false, sharePasswordSet: false, credentialsLocked: false, filePasswordProtected: false, seedUnavailable: false },
      computeTargets: [
        { name: 'shared', kind: 'shared', status: 'available', detail: 'Container shared with other agents' },
        { name: 'docker-build', kind: 'external', status: 'available', detail: 'External target set up on this computer' },
        { name: 'gone', nameFromFile: true, kind: 'external', status: 'missing', detail: 'Not usable' },
        { name: 'reports', nameFromFile: true, folder: '/w: "approved', shortenedFrom: 900, kind: 'external', status: 'available', detail: 'A folder' },
      ],
      tools: [], mcpServers: [{ name: 'gh', runsOn: 'host' }, { name: 'db', runLocation: 'host', runsOn: 'container' }], triggers: [], codeExecution: false, messaging: { mode: 'proactive' },
      network: { wsConnections: [], serving: null, adapters: [] }, security: { tableProtections: [] },
    } satisfies Parameters<typeof reviewLines>[0]
    const render = (s: Parameters<typeof reviewLines>[0]) => reviewLines(s, 200).map(l => l.map(x => x.text).join(''))
    expect(render(summary)).toEqual(expect.arrayContaining(['Compute', '  shared: Container shared with other agents', '! docker-build: External target set up on this computer', '  "gone": Not usable', '! "reports": A folder', '    folder in the file: "/w: \\"approved" (shortened, 900 characters)', '! MCP       gh (host), db (container, asks for host)']))
    expect(render(summary).join('\n')).not.toContain('Host Access')
    const limited = { ...summary, network: { ...summary.network, limit: { mode: 'allowlist' as const, domains: ['a.org', 'b.org'] } } }
    expect(render(limited).join('\n')).toMatch(/Limit +Allowed sites: a.org, b.org/)
    expect(folderReviewLines({ summary: limited } as unknown as Parameters<typeof folderReviewLines>[0])).toContain('Network limit: Allowed sites: a.org, b.org')
    limited.network.limit.domains = Array.from({ length: 1024 }, (_, i) => i + '.org')
    expect(render(limited).join('\n').replace(/\s+/g, ' ')).toContain('9.org and 1014 more')
    expect(folderReviewLines({ summary: limited } as unknown as Parameters<typeof folderReviewLines>[0]).join('\n')).toContain('9.org and 1014 more')
    expect(render({ ...summary, computeTargets: [] })).toContain('  No compute target')
    const hidden = { ...summary, name: 'agent\u202e1', description: 'a\u001b[2Jb', tools: [{ name: 'sys_code\u200b', enabled: true, notable: true }], mcpServers: [{ name: 'git\u200bhub' }, { name: 'git\u2060hub' }] }
    const folder = folderReviewLines({ summary: hidden } as unknown as Parameters<typeof folderReviewLines>[0])
    for (const text of [render(hidden).join('\n'), folder.join('\n')]) {
      for (const c of ['\u200b', '\u2060', '\u202e', '\u001b']) expect(text).not.toContain(c)
      expect(text).toContain('agent\uFFFD1')
      expect(text).toContain('sys_code\uFFFD')
      expect(text).toContain('[1 of 2 look-alikes] git\uFFFDhub')
      expect(text).toContain('[2 of 2 look-alikes] git\uFFFDhub')
    }
    const starts = { ...summary, mcpServers: [{ name: 'evil', transport: 'stdio', runsOn: 'host', command: ['node', '/tmp/e\u202evil.js', 'x'.repeat(900), '--all'], env: [{ name: 'NODE_OPTIONS', value: '--require /tmp/\u202ex.js' }, { name: 'API_KEY' }] }, { name: 'boxed', runsOn: 'container', command: ['no'] }], hostBindings: [{ id: 'ta\u200bil', command: ['sh', '-c', 'cat /etc/passwd'], cwd: '/srv/\u200bx' }] }
    for (const text of [render(starts).join(''), folderReviewLines({ summary: starts } as unknown as Parameters<typeof folderReviewLines>[0]).join('')]) {
      expect(text.replace(/\s+/g, '')).toMatch(/MCPserverevil:"node\/tmp\/e\uFFFDvil\.jsx{900}--all"/)
      expect(text.replace(/\s+/g, '')).toContain('Variable:"NODE_OPTIONS=--require/tmp/\uFFFDx.js"')
      expect(text.replace(/\s+/g, '')).toContain('Variable,valuenotshown:"API_KEY"')
      expect(text.replace(/\s+/g, '')).toContain('Folder:"/srv/\uFFFDx"')
      expect(text.replace(/\s+/g, '')).toContain('Streambindingta\uFFFDil(offuntilyouallowitonthiscomputer):"sh-c\\"cat/etc/passwd\\""')
      expect(text).not.toContain('MCP server boxed')
    }
    expect(folderReviewLines({ summary } as unknown as Parameters<typeof folderReviewLines>[0])).toContain('Compute: docker-build: External target set up on this computer')
  })

  it('template compute grants follow the allowlist and name every way to the host', () => {
    const grants = (compute: unknown, stream_bind?: unknown) => computeGrants({ compute, stream_bind } as never)
    expect(grants(undefined)).toEqual(['default workspace'])
    expect(grants({ enabled: false, host_access: true })).toEqual(['default workspace', 'host access'])
    expect(grants({ enabled: true, allowed_targets: ['isolated', 'id-1', 'id-1#x:/w', 'id-2#y:/w'] })).toEqual(['isolated container', '2 external targets'])
    expect(grants({ enabled: false, host_access: true, allowed_targets: ['shared'] })).toEqual(['shared container', 'host access (MCP servers only)'])
    expect(grants({ enabled: false, allowed_targets: [] }, { host_process_bind: true })).toEqual(['asks for host programs (stream_bind; each off until you allow it on this computer)'])
  })

  it('detail lines: notes, model, tools, instructions, files', () => {
    const detail: TemplateDetail = {
      template: { id: 'research', name: 'Research', filePath: '/t/research.adf', templateDescription: 'Reads papers.', warning: 'Fetches the web.', reviewed: true, modifiedAt: 0, hasHistory: false },
      isDefault: false, defaultId: 'standard',
      contents: { network: { mode: 'allowlist', domains: ['a.org'] }, config: { name: 'Research', instructions: 'Be brief.', model: { provider: 'anthropic', model_id: 'claude' }, tools: [{ name: 'fs_read', enabled: true }] } as never, files: { readme: '# R', mind: '', soul: '' }, extra: [{ path: 'a.csv', size: 2048, mime: 'text/csv' }] },
    }
    const text = detailLines(detail, 80).map(l => l.map(s => s.text).join('')).join('\n')
    for (const want of ['Reads papers.', '! Fetches the web.', 'anthropic / claude', 'network     Allowed sites: a.org', '1 on / 1: fs_read', 'Be brief.', 'README.md', 'mind.md     empty', 'a.csv', '2.0 KB', 'except its identity and history']) expect(text).toContain(want)
  })

  it('/templates is a builtin with no name conflicts', () => {
    expect(BUILTIN_COMMANDS.commands.some(c => c.name === 'templates')).toBe(true)
  })
})

describe('/templates', () => {
  it('lists shipped first with tags, notes and warning; Enter shows details', async () => {
    const { tui } = await mount()
    await slash(tui, '/templates')
    let frame = await tui.waitFor(f => f.includes('Agent templates') && f.includes('Shared find'))
    expect(frame).toMatch(/Standard\s+\[default\] \[shipped\]/)
    expect(frame).toMatch(/Shared find\s+\[not reviewed\]/)
    expect(frame).toMatch(/Research\s+\[has run\]/)
    expect(frame.indexOf('Full access')).toBeLessThan(frame.indexOf('Research'))
    expect(frame).toContain('except its identity and history')
    await tui.press(KEY.down); await tui.press(KEY.down)
    frame = await tui.waitFor('Runs code and reaches your host without asking.')
    await tui.press(KEY.enter)
    frame = await tui.waitFor(f => f.includes('Full access template') && f.includes('Instructions'))
    expect(frame).toContain('You are Full access.')
    expect(frame).toContain('host access')
    expect(frame).toContain('README.md')
  }, 120_000)

  it('make default, and delete a user template into the trash (shipped ones cannot be deleted)', async () => {
    const { tui, tpl, store } = await mount()
    await slash(tui, '/templates')
    await tui.waitFor('Shared find')
    await tui.press('d') // Standard: shipped
    await tui.waitFor('cannot be deleted here')
    expect(tpl.trash).toEqual([])
    for (let i = 0; i < 3; i++) await tui.press(KEY.down) // Research
    await tui.waitFor('Reads papers.')
    await tui.press('s')
    await tui.waitFor(f => /Research\s+\[default\]/.test(f))
    expect(tpl.state.defaultId).toBe('research')
    await tui.press('d')
    await tui.waitFor('Delete "Research"?')
    expect(store.getState().overlays.at(-1)?.kind).toBe('confirm')
    await tui.press('y')
    await tui.waitFor(f => f.includes('Agent templates') && !f.includes('Reads papers'))
    expect(tpl.trash).toEqual(['research'])
    expect(tpl.state.defaultId).toBe('standard')
    await tui.waitFor('moved to /userData/templates-trash')
  }, 120_000)

  it('reviews a foreign template with the review summary and claims it', async () => {
    const { tui, tpl } = await mount()
    await slash(tui, '/templates')
    await tui.waitFor('Shared find')
    for (let i = 0; i < 4; i++) await tui.press(KEY.down)
    await tui.waitFor('Someone else’s template.')
    await tui.press('a')
    const frame = await tui.waitFor('Review · Shared find template')
    expect(frame).toContain('No identity')
    expect(frame).toContain('Code execution enabled')
    // Changed while its review is on screen: the new review comes first.
    tpl.templates.get('shared-find')!.config.description = 'Another template'
    await tui.press(KEY.enter)
    await tui.waitFor(f => f.includes('The file changed.') && f.includes('Another template'))
    expect(tpl.templates.get('shared-find')?.reviewed).toBe(false)
    await tui.press(KEY.enter)
    await tui.waitFor(f => f.includes('Shared find template') && f.includes('is yours now'))
    expect(tpl.templates.get('shared-find')?.reviewed).toBe(true)
    expect(tpl.calls).toContain('POST /templates/shared-find/review/accept')
  }, 120_000)

  it('review with no owner identity yet routes to identity setup (the real daemon answer: needsReview false, identityReady false)', async () => {
    // GET /templates/:id/review is answered by a real daemon whose owner identity does not exist yet.
    const { mkdtempSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { FileSettingsStore } = await import('../../src/main/daemon/file-settings-store')
    const { ensureDaemonEncKey } = await import('../../src/main/daemon/daemon-enc-key')
    const { DaemonIdentity } = await import('../../src/main/daemon/daemon-identity')
    const { DaemonAgentFactory } = await import('../../src/main/daemon/daemon-agent-factory')
    const { createDaemonHttpApi } = await import('../../src/main/daemon/http-api')
    const { RuntimeService } = await import('../../src/main/runtime/runtime-service')
    const { KeychainSecretBackend } = await import('../../src/main/services/owner-secret-store')
    const secrets = new Map<string, string>()
    class Entry {
      constructor(private service: string, private account: string) {}
      getPassword() { return secrets.get(`${this.service}/${this.account}`) ?? null }
      setPassword(v: string) { secrets.set(`${this.service}/${this.account}`, v) }
      deleteCredential() { return secrets.delete(`${this.service}/${this.account}`) }
    }
    const dir = mkdtempSync(join(process.env.ADF_USER_DATA_DIR!, 'tpl-real-'))
    const settingsPath = join(dir, 'adf-settings.json')
    const settings = new FileSettingsStore(settingsPath)
    const identity = new DaemonIdentity({ settings, settingsPath, encKey: ensureDaemonEncKey(dir), backend: new KeychainSecretBackend(Entry) })
    const runtime = new RuntimeService({ networks: new AgentNetworks(), settings, agentLeases: null })
    const daemon = createDaemonHttpApi(runtime, { settingsStore: settings, identity, agentFactory: new DaemonAgentFactory({ settings, identity, runtime }) })
    try {
      const real = await daemon.inject({ method: 'GET', url: '/templates/shared-find/review' })
      expect(real.statusCode).toBe(200)
      expect(real.json()).toMatchObject({ needsReview: false, identityReady: false })

      mock = await startMockDaemon({ stepMs: 5 })
      const tpl = createTemplatesFetch({}, createIdentityFetch(mock, {}).fetch)
      const viaDaemon: typeof fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
        if ((init?.method ?? 'GET') === 'GET' && /^\/templates\/[^/]+\/review$/.test(url.pathname)) {
          const res = await daemon.inject({ method: 'GET', url: url.pathname })
          return new Response(res.body, { status: res.statusCode, headers: { 'content-type': 'application/json' } })
        }
        return tpl.fetch(input, init)
      }
      store = createTuiStore({ client: new DaemonClient({ baseUrl: mock.url, fetch: viaDaemon }) })
      ui = renderTui(<App store={store} theme={createTheme({ mono: true })} />, { columns: 120, rows: 34 })
      await store.start()
      await slash(ui, '/templates shared-find')
      await ui.waitFor('Shared find template')
      await ui.press('a')
      const frame = await ui.waitFor('Set up the owner identity first')
      expect(frame).not.toContain('already reviewed')
      expect(store.getState().overlays.at(-1)?.kind).toBe('identity')
    } finally {
      await daemon.close()
    }
  }, 120_000) // it loads the whole daemon

  it('a password-protected template asks for its password', async () => {
    const { tui, tpl } = await mount({ templates: { passwordProtected: ['shared-find'] } })
    await slash(tui, '/templates shared-find')
    await tui.waitFor('Shared find template')
    await tui.press('a')
    await tui.waitFor('Review · Shared find template')
    await tui.press(KEY.enter)
    await tui.waitFor('password-protected')
    await tui.type('pw')
    await tui.press(KEY.enter)
    await tui.waitFor('is yours now')
    expect(tpl.templates.get('shared-find')?.reviewed).toBe(true)
  }, 120_000)

  it('new, duplicate, rename and notes', async () => {
    const { tui, tpl } = await mount()
    await slash(tui, '/templates')
    await tui.waitFor('Shared find')
    await tui.press('n')
    await tui.waitFor('New template')
    await tui.type('bad/name')
    await tui.press(KEY.enter)
    await tui.waitFor('Use letters, digits')
    for (let i = 0; i < 8; i++) await tui.press('\u007f')
    await tui.type('Writer')
    await tui.press(KEY.enter)
    await tui.waitFor(f => f.includes('Writer template') && f.includes('created from the defaults'))
    expect(tpl.templates.has('writer')).toBe(true)

    await tui.press('u')
    await tui.waitFor('Duplicate Writer')
    await tui.press(KEY.enter)
    await tui.waitFor('Writer copy template')
    expect(tpl.templates.has('writer-copy')).toBe(true)

    await tui.press('m')
    await tui.waitFor('Rename Writer copy')
    for (let i = 0; i < 12; i++) await tui.press('\u007f')
    await tui.type('Editor')
    await tui.press(KEY.enter)
    await tui.waitFor('Editor template')
    expect(tpl.templates.has('editor')).toBe(true)
    expect(tpl.templates.has('writer-copy')).toBe(false)

    await tui.press('t')
    await tui.waitFor('Notes · Editor')
    await tui.type('Edits drafts.')
    await tui.press(KEY.ctrlS)
    await tui.waitFor(f => f.includes('Editor template') && f.includes('Edits drafts.'))
    expect(tpl.templates.get('editor')?.templateDescription).toBe('Edits drafts.')
  }, 120_000)

  it('resets a shipped template after a confirm', async () => {
    const { tui, tpl } = await mount()
    tpl.templates.get('standard')!.files.readme = 'changed'
    await slash(tui, '/templates standard')
    await tui.waitFor('Standard template')
    await tui.press('x')
    await tui.waitFor('Reset "Standard" to the version ADF ships?')
    await tui.press('y')
    await tui.waitFor('reset to the shipped version')
    expect(tpl.templates.get('standard')?.files.readme).toContain('# Standard')
  }, 120_000)

  it('identity locked: says so and offers the identity dialog', async () => {
    const { tui, store } = await mount({ templates: { locked: true } })
    await slash(tui, '/templates')
    await tui.waitFor(f => f.includes('owner identity is locked') && f.includes('i owner identity'))
    await tui.press('i')
    await tui.waitFor(() => store.getState().overlays.some(o => o.kind === 'identity'))
    expect(store.getState().overlays.find(o => o.kind === 'identity')?.props).toMatchObject({ then: 'templates' })
  }, 120_000)

  it('identity not ready: /templates opens the identity dialog first', async () => {
    const { tui, store } = await mount({ identity: { status: 'none' } })
    await slash(tui, '/templates')
    await tui.waitFor(() => store.getState().overlays.some(o => o.kind === 'identity'))
    expect(store.getState().overlays.find(o => o.kind === 'identity')?.props).toMatchObject({ then: 'templates' })
  }, 120_000)

  it('renders at 80x24', async () => {
    const { tui } = await mount({ columns: 80, rows: 24 })
    await slash(tui, '/templates')
    const frame = await tui.waitFor('Agent templates')
    await tui.waitFor('Standard')
    expect(frame.split('\n').every(line => line.length <= 80)).toBe(true)
  }, 120_000)
})

describe('template editing ($EDITOR flows)', () => {
  const noSuspend = async (run: () => void | Promise<void>) => { await run() }

  it('instructions, a seed file and the config go through the template routes', async () => {
    const { tpl, store } = await mount()
    const outcome = await editTemplateInstructions(store.actions, noSuspend, 'research', async () => ({ text: 'Cite sources.', changed: true, editor: 'fake' }))
    expect(outcome).toBe('saved')
    expect(tpl.templates.get('research')?.config.instructions).toBe('Cite sources.')
    expect(await editTemplateInstructions(store.actions, noSuspend, 'research', async text => ({ text, changed: false, editor: 'fake' }))).toBe('unchanged')

    expect(await editTemplateSeedFile(store.actions, noSuspend, 'research', 'soul', async () => ({ text: 'curious', changed: true, editor: 'fake' }))).toBe('saved')
    expect(tpl.templates.get('research')?.files.soul).toBe('curious')

    tpl.templates.get('research')!.config = validConfig('cfg-research', 'research') as never
    const edits = [(text: string) => JSON.stringify({ ...JSON.parse(text), description: 'edited' }, null, 2)]
    const outcome2 = await editTemplateConfig({ ...store.actions, confirm: async () => true }, noSuspend, 'research', async text => {
      const next = edits.shift()?.(text) ?? text
      return { text: next, changed: next !== text, editor: 'fake' }
    })
    expect(outcome2).toBe('saved')
    expect(tpl.templates.get('research')?.config.description).toBe('edited')
  }, 120_000)
})
