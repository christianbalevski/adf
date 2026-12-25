import { describe, it, expect } from 'vitest'
import { summarizeOverride, countOverrides, credentialFormLoad } from '../../../src/renderer/components/providers/override-utils'
import type { ProviderConfig, ProviderCredentialFileInfo } from '../../../src/shared/types/ipc.types'

const app: ProviderConfig = {
  id: 'anthropic', type: 'anthropic', name: 'Anthropic', baseUrl: '', apiKey: 'sk-app',
  defaultModel: 'claude-app', params: [], requestDelayMs: 0,
}

const file = (over: Partial<ProviderCredentialFileInfo>): ProviderCredentialFileInfo => ({
  filePath: '/a/x.adf', fileName: 'x.adf', hasCredentials: false, populatedKeys: [], ...over,
})

describe('summarizeOverride', () => {
  it("treats Studio's unchanged key-less copy as not an override", () => {
    const s = summarizeOverride(file({ providerConfig: { defaultModel: 'claude-app', params: [], requestDelayMs: 0 } }), app)
    expect(s.isOverride).toBe(false)
    expect(s.badges).toEqual([])
  })

  it('an own key is an override', () => {
    expect(summarizeOverride(file({ hasCredentials: true, populatedKeys: ['apiKey'] }), app).badges).toEqual(['Own key'])
  })

  it('a differing model, params, or delay is an override', () => {
    const s = summarizeOverride(file({ providerConfig: { defaultModel: 'claude-other', params: [{ key: 'k', value: '1' }], requestDelayMs: 500 } }), app)
    expect(s.isOverride).toBe(true)
    expect(s.badges).toEqual(['Model: claude-other', 'Own params', 'Delay: 500 ms'])
  })

  it('another address is an override, not "Same as app"', () => {
    const s = summarizeOverride(file({ providerConfig: { defaultModel: 'claude-app' }, otherAddress: 'https://elsewhere.example/v1' }), app)
    expect(s).toEqual({ isOverride: true, badges: ['Sends to: https://elsewhere.example/v1'] })
  })

  it('ignores blank param rows and an empty model', () => {
    const s = summarizeOverride(file({ providerConfig: { defaultModel: '', params: [{ key: '', value: '' }] } }), app)
    expect(s.isOverride).toBe(false)
  })

  it('a parameter whose key is not text, in the copy or in the app values, does not break the list', () => {
    const params = [{ key: 5 }] as unknown as ProviderConfig['params']
    expect(summarizeOverride(file({ providerConfig: { params } }), app)).toEqual({ isOverride: false, badges: [] })
    expect(summarizeOverride(file({ providerConfig: { params: [{ key: 'k', value: '1' }] } }), { ...app, params }).badges).toEqual(['Own params'])
  })

  it('a copy that cannot be read says so', () => {
    const problem = "This agent's settings for the provider can't be read."
    expect(summarizeOverride(file({ problem }), app)).toEqual({ isOverride: true, badges: [problem] })
  })

  it('counts only real overrides', () => {
    expect(countOverrides([
      file({ providerConfig: { defaultModel: 'claude-app' } }),
      file({ filePath: '/a/y.adf', hasCredentials: true, populatedKeys: ['apiKey'] }),
    ], app)).toBe(1)
  })
})

describe("credentialFormLoad (the override form's key field)", () => {
  it('keeps the error a remote daemon answers instead of dropping it', () => {
    const remote = credentialFormLoad({ credentials: {}, error: "Stored credential values stay on the daemon's machine: a remote daemon never sends them to Studio." })
    expect(remote).toEqual({ apiKey: '', providerConfig: null, error: expect.stringMatching(/never sends them to Studio/) })
  })

  it("a read value and the copy's fields, with no error", () => {
    expect(credentialFormLoad({ credentials: { apiKey: 'sk-1' }, providerConfig: { defaultModel: 'm' } })).toEqual({ apiKey: 'sk-1', providerConfig: { defaultModel: 'm' }, error: null })
    expect(credentialFormLoad(undefined)).toEqual({ apiKey: null, providerConfig: null, error: null })
  })
})
