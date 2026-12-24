import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ClaimContent, ReviewContent } from '../../../src/renderer/components/common/AgentReviewDialog'
import type { AgentConfigSummary } from '../../../src/shared/types/ipc.types'

;(globalThis as { React?: typeof React }).React = React

const summary: AgentConfigSummary = {
  name: 'agent-1', description: '', computeTier: 'host', autostart: false,
  identity: { agentDid: null, fileOwnerDid: null, ownerIsYou: true, scenario: 'mine', needsClaim: false, sharePasswordSet: false, credentialsLocked: false, filePasswordProtected: false, seedUnavailable: false },
  tools: [], mcpServers: [], triggers: [], codeExecution: false, messaging: { mode: 'proactive' },
  network: { wsConnections: [], serving: null, adapters: [] }, security: { tableProtections: [] },
}
const html = (patch: Partial<AgentConfigSummary>) => renderToStaticMarkup(<ReviewContent summary={{ ...summary, ...patch }} />)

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
