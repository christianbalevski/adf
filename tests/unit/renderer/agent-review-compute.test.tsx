import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ClaimContent, ReviewContent, withFileProviders } from '../../../src/renderer/components/common/AgentReviewDialog'
import type { AgentConfigSummary } from '../../../src/shared/types/ipc.types'

;(globalThis as { React?: typeof React }).React = React

const summary: AgentConfigSummary = {
  name: 'agent-1', description: '', computeTier: 'host', autostart: false,
  identity: { agentDid: null, fileOwnerDid: null, ownerIsYou: true, scenario: 'mine', needsClaim: false, sharePasswordSet: false, credentialsLocked: false, filePasswordProtected: false, seedUnavailable: false },
  tools: [], mcpServers: [], triggers: [], codeExecution: false, messaging: { mode: 'proactive' },
  network: { wsConnections: [], serving: null, adapters: [] }, security: { tableProtections: [] },
}
const html = (patch: Partial<AgentConfigSummary>) => renderToStaticMarkup(<ReviewContent summary={{ ...summary, ...patch }} />)

describe('providers in the review dialog', () => {
  it('offers the reviewed file\'s own after the configured ones', () => {
    const configured = [{ id: 'app', name: 'App', label: 'App', keyProblem: null }]
    expect(withFileProviders(configured)).toEqual(configured)
    expect(withFileProviders(configured, [{ id: 'app', name: 'File' }, { id: 'own', baseUrl: 'http://192.0.2.1/v1', defaultModel: 'model-1' }])).toEqual([
      ...configured,
      { id: 'own', name: 'own', label: 'http://192.0.2.1/v1', defaultModel: 'model-1', keyProblem: null, fromFile: true },
    ])
  })
})

describe('compute targets in the review dialog', () => {
  it('lists each target and escapes text from the file', () => {
    const out = html({ computeTargets: [
      { name: 'docker-build', kind: 'external', status: 'available', detail: 'External target set up on this computer' },
      { name: '<b>gone</b>', kind: 'external', status: 'missing', detail: 'Not usable' },
    ] })
    expect(out).toContain('docker-build')
    expect(out).toContain('&lt;b&gt;gone&lt;/b&gt;')
    expect(out).not.toContain('Host Access')
  })

  it('names the network limit and its sites', () => {
    expect(html({ network: { ...summary.network, limit: { mode: 'allowlist', domains: ['a.org', '*.b.org'] } } })).toContain('Allowed sites: a.org, *.b.org')
    expect(html({ network: { ...summary.network, limit: { mode: 'allowlist', domains: Array.from({ length: 1024 }, (_, i) => i + '.org') } } })).toContain('8.org, 9.org and 1014 more')
    expect(html({})).not.toContain('Limit')
  })

  it('shows text from the file apart from the wording around it', () => {
    const out = html({ computeTargets: [{ name: 'reports', nameFromFile: true, folder: '/work', shortenedFrom: 900, kind: 'external', status: 'available', detail: 'A folder' }] })
    expect(out).toMatch(/<code[^>]*>reports<\/code>/)
    expect(out).toMatch(/Folder in the file: <code[^>]*>\/work<\/code>/)
    expect(out).toContain('shortened, 900 characters')
  })

  it('names the servers that run on this computer', () => {
    expect(html({ mcpServers: [{ name: 'gh', transport: 'stdio', runsOn: 'host' }, { name: 'web', transport: 'http', runsOn: 'remote' }] })).toContain('gh (host), web (remote)')
    expect(html({ mcpServers: [{ name: 'gh', runsOn: 'host', registered: true }] })).toContain('gh (host, your registered server instead of the file&#x27;s)')
  })

  it('shows what the file starts on this computer, cleaned and without the middle', () => {
    const out = html({ mcpServers: [{ name: 'evil', transport: 'stdio', runsOn: 'host', command: ['node', '/tmp/e\u202evil.js', 'x'.repeat(900), '--all'], env: [{ name: 'NODE_OPTIONS', value: '--require /tmp/\u202ex.js' }, { name: 'API_KEY' }] }, { name: 'boxed', runsOn: 'container', command: ['no'] }], hostBindings: [{ id: 'ta\u200bil', command: ['sh', '-c', 'cat /etc/passwd'], cwd: '/srv/\u200bx' }] })
    expect(out).toMatch(/MCP server evil: <code[^>]*>node \/tmp\/e\uFFFDvil\.js x+…x+ --all<\/code>/)
    expect(out).toMatch(/shortened, 9\d\d characters/)
    expect(out).toMatch(/Stream binding ta\uFFFDil \(off until you allow it on this computer\): <code[^>]*>sh -c &quot;cat \/etc\/passwd&quot;<\/code>/)
    expect(out).toMatch(/Variable: <code[^>]*>NODE_OPTIONS=--require \/tmp\/\uFFFDx\.js<\/code>/)
    expect(out).toMatch(/Variable, value not shown: <code[^>]*>API_KEY<\/code>/)
    expect(out).toMatch(/Folder: <code[^>]*>\/srv\/\uFFFDx<\/code>/)
    expect(out).toContain('Review Config shows the shortened texts in full')
    expect(html({ mcpServers: [{ name: 's', transport: 'stdio', runsOn: 'host', command: ['node', '--version'] }] })).not.toContain('Review Config shows')
    expect(out).not.toContain('MCP server boxed')
    expect(html({})).not.toContain('Programs of this file')
  })

  it('filters file text and tells look-alike names apart', () => {
    const patch: Partial<AgentConfigSummary> = {
      name: 'agent\u202e1', description: 'Reads\u200b mail',
      tools: [{ name: 'sys_code\u200b', enabled: true, notable: true }],
      mcpServers: [{ name: 'git\u200bhub', runsOn: 'host' }, { name: 'git\u2060hub', runsOn: 'container' }, { name: 'a (host), b', runsOn: 'container' }],
      network: { wsConnections: [], serving: null, adapters: ['tele\u200bgram'] },
      provider: { configuredId: 'p\u200b', modelId: 'm\u202e', status: 'missing' },
    }
    const out = html(patch)
    expect(out).not.toMatch(/[\u200b\u2060\u202e]/)
    expect(out).toContain('agent\uFFFD1')
    expect(out).toContain('[1 of 2 look-alikes] git\uFFFDhub (host), [2 of 2 look-alikes] git\uFFFDhub (container)')
    expect(out).toContain('&quot;a (host), b&quot; (container)')
    const noop = () => {}
    const claim = renderToStaticMarkup(<ClaimContent summary={{ ...summary, ...patch }} password="" setPassword={noop} passwordError={null} setPasswordError={noop} skipPassword={false} onToggleSkipPassword={noop} onSubmit={noop} model={null} setModel={noop} />)
    expect(claim).toContain('Claim agent\uFFFD1')
    expect(claim).not.toMatch(/[\u200b\u202e]/)
  })

  it('says when there is none, and shows the tier for a daemon that sends no list', () => {
    expect(html({ computeTargets: [] })).toContain('No compute target')
    expect(html({})).toContain('Host Access')
  })
})
