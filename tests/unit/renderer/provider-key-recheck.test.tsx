/**
 * Test on a provider whose stored key could not be read asks the daemon for
 * the row again, so an unlocked keychain shows without reopening the page.
 * The hook is mounted with ink: it needs a renderer that runs effects, no DOM.
 */
import { Writable } from 'node:stream'
import React, { useState } from 'react'
import { render } from 'ink'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { providerReady } from '../../../src/renderer/components/providers/provider-ready'
import { useProviderManager } from '../../../src/renderer/components/providers/useProviderManager'
import type { ProviderConfig } from '../../../src/shared/types/ipc.types'

;(globalThis as { React?: typeof React }).React = React

const row = (patch: Partial<ProviderConfig>): ProviderConfig =>
  ({ id: 'p1', type: 'openai-compatible', preset: 'groq', name: 'agent-1 LLM', baseUrl: 'https://llm.example.com/v1', apiKey: '', apiKeyStorage: 'secret-store', defaultModel: 'model-a', ...patch })

let unmount = () => {}
afterEach(() => { unmount(); vi.unstubAllGlobals() })

function mount(stored: () => ProviderConfig) {
  const getSettings = vi.fn(async () => ({ providers: [stored()] }))
  const adfApi = {
    getSettings,
    testProvider: async () => ({ status: stored().apiKeyStatus ? 'unconfigured' : 'ok' }),
    listProviderCredentialFiles: async () => ({ files: [] }),
  }
  vi.stubGlobal('window', { adfApi })
  const seen: { m?: ReturnType<typeof useProviderManager>; providers: ProviderConfig[] } = { providers: [] }
  function Host() {
    const [providers, setProviders] = useState([stored()])
    seen.providers = providers
    seen.m = useProviderManager({ providers, setProviders, defaultProviderId: 'p1', setDefaultProviderId: () => {}, flushSave: () => {} })
    return null
  }
  const app = render(<Host />, { stdout: new Writable({ write: (_c, _e, done) => done() }) as unknown as NodeJS.WriteStream, patchConsole: false, exitOnCtrlC: false })
  unmount = () => app.unmount()
  return { seen, getSettings }
}

describe('Test on a provider whose stored key is not there', () => {
  it('takes the key state from the daemon again', async () => {
    let stored = row({ apiKeyStatus: 'unavailable' })
    const { seen } = mount(() => stored)
    await vi.waitFor(() => expect(seen.m?.status.p1).toBe('unconfigured'))
    expect(providerReady(seen.providers[0], seen.m!.status.p1)).toBe(false)
    stored = row({ apiKey: '__redacted__' })
    await seen.m!.runTest('p1', true)
    await vi.waitFor(() => expect(seen.providers[0].apiKeyStatus).toBeUndefined())
    expect(seen.providers[0].apiKey).toBe('__redacted__')
    await vi.waitFor(() => expect(providerReady(seen.providers[0], seen.m!.status.p1)).toBe(true))
  })

  it('does not read settings again when the daemon named no key problem', async () => {
    const { seen, getSettings } = mount(() => row({}))
    await vi.waitFor(() => expect(seen.m?.status.p1).toBe('ok'))
    await seen.m!.runTest('p1', true)
    expect(getSettings).not.toHaveBeenCalled()
  })
})
