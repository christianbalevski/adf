import Database from 'better-sqlite3'
import { expect } from 'vitest'
import { IPC } from '../../../src/shared/constants/ipc-channels'
import { LOCAL_PROVIDER_ID } from '../../../src/shared/types/local-models.types'
import { appSettings, hashOf, rows, storedConfig, storedKeys } from '../harness/checks'
import { APP_API_KEY, MOCK_PROVIDER_ID } from '../harness/fixtures'
import { MOCK_MODEL_ID } from '../harness/mock-llm'
import type { Scenario, ScenarioContext } from '../harness/scenario'

/**
 * Settings and providers: the renderer's calls in Settings → Providers
 * (useProviderManager, SettingsPage's debounced save) and for an agent's
 * provider copies (AgentProviders, ProviderAgentOverrides).
 */

type Provider = Record<string, unknown> & { id: string; apiKey?: string }

async function appProviders(ctx: ScenarioContext): Promise<Provider[]> {
  const settings = await ctx.invoke<{ providers?: Provider[] }>(IPC.SETTINGS_GET)
  return settings.providers ?? []
}

/** The entries the owner added: every list also holds the built-in one, once. */
function added(providers: unknown): Provider[] {
  const list = providers as Provider[]
  expect(list.filter((p) => p.id === LOCAL_PROVIDER_ID)).toHaveLength(1)
  return list.filter((p) => p.id !== LOCAL_PROVIDER_ID)
}

/** What a read of a stored key shows: the key on this computer, never one of a remote daemon. */
const shownKey = (ctx: ScenarioContext, key: string) => (ctx.remote ? '__redacted__' : key)

/** PROVIDER_CREDENTIAL_GET answers the agent's own key on this computer; of a remote daemon it says where the key is. */
async function expectAgentKey(ctx: ScenarioContext, filePath: string, providerId: string, apiKey: string | undefined): Promise<void> {
  const args = { filePath, providerId }
  if (ctx.remote) expect(await ctx.refused(IPC.PROVIDER_CREDENTIAL_GET, args)).toMatchObject({ credentials: {}, error: `Stored on ${ctx.remoteAddress}.` })
  else expect((await ctx.invoke<{ credentials: unknown }>(IPC.PROVIDER_CREDENTIAL_GET, args)).credentials).toEqual(apiKey === undefined ? {} : { apiKey })
}

const SECOND_ID = 'custom:w3b001'

/**
 * Settings → Providers: add a provider with a key, edit an existing one, and
 * save the whole list back as SettingsPage does: each existing entry with
 * the apiKey the read gave it. The stored keys: unchanged for the edited
 * provider, the new key for the added one, never the placeholder.
 */
export const providerRoundTripScenario: Scenario = {
  name: 'provider-round-trip',
  description: 'Add a provider with a key, edit another, save the list back with the keys as read, list models, change the theme.',
  fixtures: [],
  quietMs: 500,
  reveals: (remote) => (remote ? [] : [[IPC.SETTINGS_GET, APP_API_KEY], [IPC.SETTINGS_GET, 'sk-second']]),
  async run(ctx) {
    const providers = await appProviders(ctx)
    expect(added(providers)).toMatchObject([{ id: MOCK_PROVIDER_ID, name: 'Mock LLM', apiKey: shownKey(ctx, APP_API_KEY) }])
    const second: Provider = { id: SECOND_ID, type: 'openai-compatible', preset: 'custom', name: 'Second LLM', baseUrl: ctx.llm.baseUrl, apiKey: 'sk-second', defaultModel: 'second-model', params: [{ key: 'temperature', value: '0.3' }] }
    // pick(): persist the new entry right away.
    await ctx.invoke(IPC.SETTINGS_SET, { providers: [...providers, second], defaultProviderId: MOCK_PROVIDER_ID })
    // The form edits the first provider's name; the debounced save writes the list as the renderer holds it.
    const read = await appProviders(ctx)
    expect(added(read).map((p) => [p.id, p.apiKey])).toEqual([[MOCK_PROVIDER_ID, shownKey(ctx, APP_API_KEY)], [SECOND_ID, shownKey(ctx, 'sk-second')]])
    const edited = read.map((p) => (p.id === MOCK_PROVIDER_ID ? { ...p, name: 'Mock LLM (edited)' } : p))
    await ctx.invoke(IPC.SETTINGS_SET, { providers: edited, defaultProviderId: MOCK_PROVIDER_ID })
    expect(await ctx.invoke(IPC.MODELS_LIST, { provider: MOCK_PROVIDER_ID })).toMatchObject({ models: [MOCK_MODEL_ID] })
    expect(await ctx.refused(IPC.MODELS_LIST, { provider: 'no-such-provider' })).toMatchObject({ models: [], error: 'Provider "no-such-provider" not found in settings.' })
    await ctx.invoke(IPC.SETTINGS_SET, { theme: 'dark' })
    const saved = await ctx.invoke<{ providers: Provider[] }>(IPC.SETTINGS_GET)
    expect(saved).toMatchObject({ theme: 'dark', defaultProviderId: MOCK_PROVIDER_ID })
    expect(added(saved.providers)).toMatchObject([{ name: 'Mock LLM (edited)' }, { name: 'Second LLM' }])
  },
  check(run) {
    expect(appSettings(run)).toMatchObject({ defaultProviderId: MOCK_PROVIDER_ID })
    expect(added(appSettings(run).providers)).toMatchObject([{ id: MOCK_PROVIDER_ID, name: 'Mock LLM (edited)', apiKey: APP_API_KEY }, { id: SECOND_ID, name: 'Second LLM', apiKey: 'sk-second' }])
    // The theme is this Studio's own setting, not the daemon's.
    expect(appSettings(run)).not.toHaveProperty('theme')
    expect(run.state.userDataJson['studio-client-settings.json']).toMatchObject({ theme: 'dark' })
  },
}

/**
 * An agent's own provider copy, on a file that is not open: attach, set its
 * key, replace it, "Copy app key" (the renderer sends the app key as it read
 * it), read it back for the form, the key-source badge, then detach.
 */
export const agentProviderKeyScenario: Scenario = {
  name: 'agent-provider-key',
  description: 'On agent-1 (not open): attach a provider copy, set and replace its key, copy the app key, read it back, detach it.',
  fixtures: [{ name: 'agent-1' }],
  quietMs: 500,
  reveals: (remote) => (remote ? [] : [[IPC.SETTINGS_GET, APP_API_KEY], ...[APP_API_KEY, 'sk-agent-1', 'sk-agent-2'].map((key) => [IPC.PROVIDER_CREDENTIAL_GET, key] as const)]),
  async run(ctx) {
    const { filePath } = ctx.agent('agent-1')
    const providerId = MOCK_PROVIDER_ID
    const app = (await appProviders(ctx)).find((p) => p.id === providerId)!
    const copy = { id: providerId, type: 'openai-compatible', name: 'Mock LLM', baseUrl: ctx.llm.baseUrl, defaultModel: MOCK_MODEL_ID, params: [{ key: 'top_p', value: '0.9' }] }
    const keySource = async () => (await ctx.invoke<{ sources: Record<string, string> }>(IPC.PROVIDER_AGENT_KEY_SOURCES, { filePath, providers: [{ id: providerId, type: 'openai-compatible', baseUrl: ctx.llm.baseUrl }] })).sources[providerId]
    await ctx.invoke(IPC.PROVIDER_ATTACH, { filePath, provider: copy })
    expect(await keySource()).toBe('app')
    await ctx.invoke(IPC.PROVIDER_CREDENTIAL_SET, { filePath, providerId, value: 'sk-agent-1' })
    await expectAgentKey(ctx, filePath, providerId, 'sk-agent-1')
    // Replace key.
    await ctx.invoke(IPC.PROVIDER_CREDENTIAL_SET, { filePath, providerId, value: 'sk-agent-2' })
    await expectAgentKey(ctx, filePath, providerId, 'sk-agent-2')
    expect(await keySource()).toBe('agent')
    // Copy app key: the key exactly as the settings read gave it. The placeholder is never what is stored.
    await ctx.invoke(IPC.PROVIDER_CREDENTIAL_SET, { filePath, providerId, value: app.apiKey })
    await expectAgentKey(ctx, filePath, providerId, APP_API_KEY)
    expect(storedValue(filePath, `provider:${providerId}:apiKey`)).toBe(APP_API_KEY)
    expect(await ctx.invoke(IPC.MODELS_LIST, { provider: providerId, filePath })).toMatchObject({ models: [MOCK_MODEL_ID] })
    expect(await ctx.invoke(IPC.PROVIDER_ATTACH, { filePath, provider: { ...copy, defaultModel: 'mock-model-2' } })).toMatchObject({ alreadyAttached: true })
    // Neither open nor in a tracked folder: not listed.
    expect(await ctx.invoke(IPC.PROVIDER_CREDENTIAL_LIST_FILES, { providerId })).toMatchObject({ files: [] })
    await ctx.invoke(IPC.PROVIDER_DETACH, { filePath, providerId })
    await expectAgentKey(ctx, filePath, providerId, undefined)
  },
  check(run) {
    expect(storedKeys(run, 'agent-1')).toEqual({})
    expect(storedConfig(run, 'agent-1').providers ?? []).toEqual([])
    expect(added(appSettings(run).providers)).toMatchObject([{ id: MOCK_PROVIDER_ID, apiKey: APP_API_KEY }])
  },
}

/** A plain value in the file's keystore as stored now. */
function storedValue(filePath: string, purpose: string): string | null {
  const db = new Database(filePath, { readonly: true, fileMustExist: true })
  try {
    const row = db.prepare('SELECT value FROM adf_identity WHERE purpose = ?').get(purpose) as { value: Buffer } | undefined
    return row ? row.value.toString('utf-8') : null
  } finally {
    db.close()
  }
}

/** Sign-in state with no session anywhere: status and sign-out of ChatGPT and Grok. */
export const subscriptionStatusScenario: Scenario = {
  name: 'subscription-status',
  description: 'ChatGPT and Grok sign-in status with no session, sign out, status again.',
  fixtures: [],
  quietMs: 500,
  async run(ctx) {
    const signedOut = async () => {
      expect(await ctx.invoke(IPC.CHATGPT_AUTH_STATUS)).toMatchObject({ authenticated: false })
      expect(await ctx.invoke(IPC.GROK_AUTH_STATUS)).toMatchObject({ authenticated: false, flowPending: false })
    }
    await signedOut()
    expect(await ctx.invoke(IPC.CHATGPT_AUTH_LOGOUT)).toMatchObject({ success: true })
    expect(await ctx.invoke(IPC.GROK_AUTH_LOGOUT)).toMatchObject({ success: true })
    await signedOut()
  },
}

/**
 * An agent whose credentials are locked on this machine (sealed to another
 * owner, openable with a share password), not open: the agent overrides
 * form saves its provider key over the sealed one, then a key for a
 * provider it has no key for yet. Studio asks Replace / Cancel
 * (services/locked-credential-prompt.ts); every dialog is answered Replace.
 */
export const lockedCredentialsScenario: Scenario = {
  name: 'locked-credentials',
  description: 'agent-1 with credentials sealed to another owner (not open): replace the sealed provider key, add a key for another provider.',
  fixtures: [{ name: 'agent-1', lockedCredentials: { sharePassword: 'share-pw-1' } }],
  quietMs: 500,
  reveals: (remote) => (remote ? [] : [[IPC.PROVIDER_CREDENTIAL_GET, 'sk-new'], [IPC.PROVIDER_CREDENTIAL_GET, 'sk-other']]),
  warnings: ['agent-1 credential_replaced', 'agent-1 credential_replaced'],
  shows: () => ['dialog.showMessageBox', 'dialog.showMessageBox'],
  async run(ctx) {
    const { filePath } = ctx.agent('agent-1')
    ctx.setDialogs({ showMessageBox: () => ({ response: 0 }) })
    await ctx.invoke(IPC.PROVIDER_CREDENTIAL_SET, { filePath, providerId: MOCK_PROVIDER_ID, value: 'sk-new' })
    await ctx.invoke(IPC.PROVIDER_CREDENTIAL_SET, { filePath, providerId: 'other-llm', value: 'sk-other' })
    await expectAgentKey(ctx, filePath, MOCK_PROVIDER_ID, 'sk-new')
    await expectAgentKey(ctx, filePath, 'other-llm', 'sk-other')
  },
  check(run, ctx) {
    const where = ctx.remote ? 'the daemon\'s machine' : 'this machine'
    const replace = { buttons: ['Replace', 'Cancel'], defaultId: 1, cancelId: 1 }
    expect(run.local.filter((c) => c.api === 'dialog.showMessageBox').map((c) => c.args[0])).toMatchObject([
      { ...replace, message: `The saved "provider:${MOCK_PROVIDER_ID}:apiKey" of this agent is sealed, and its credentials are locked on ${where}.` },
      { ...replace, message: `This agent's credentials are locked on ${where}.` },
    ])
    expect(rows(run, 'agent-1', 'adf_identity')).toEqual(expect.arrayContaining([
      expect.objectContaining({ purpose: `provider:${MOCK_PROVIDER_ID}:apiKey`, value: hashOf('sk-new'), encryption_algo: 'plain' }),
      expect.objectContaining({ purpose: 'provider:other-llm:apiKey', value: hashOf('sk-other'), encryption_algo: 'plain' }),
    ]))
  },
}

/**
 * The owner's own agent (credentials sealed to this machine's owner and
 * runtime keys), not open: the agent overrides form replaces its provider
 * key. The envelope opens with this machine's keys, so the new key is
 * sealed like the old one and nothing asks (`shows`).
 */
export const ownerSealedKeyScenario: Scenario = {
  name: 'owner-sealed-key',
  description: 'agent-1 with its provider key sealed to this owner (not open): replace the key; it stays sealed.',
  fixtures: [{ name: 'agent-1', ownerSealedKey: 'sk-sealed-old' }],
  quietMs: 500,
  async run(ctx) {
    const { filePath } = ctx.agent('agent-1')
    const purpose = `provider:${MOCK_PROVIDER_ID}:apiKey`
    ctx.setDialogs({ showMessageBox: () => ({ response: 0 }) })
    const before = storedValue(filePath, purpose)
    await ctx.invoke(IPC.PROVIDER_CREDENTIAL_SET, { filePath, providerId: MOCK_PROVIDER_ID, value: 'sk-sealed-new' })
    expect(storedValue(filePath, purpose)).not.toBe(before)
    expect(await ctx.invoke(IPC.PROVIDER_AGENT_KEY_SOURCES, { filePath, providers: [{ id: MOCK_PROVIDER_ID, type: 'openai-compatible', baseUrl: ctx.llm.baseUrl }] }))
      .toMatchObject({ sources: { [MOCK_PROVIDER_ID]: 'locked' } })
  },
  check(run) {
    expect(storedKeys(run, 'agent-1')).toMatchObject({ [`provider:${MOCK_PROVIDER_ID}:apiKey`]: 'env:credentials' })
  },
}

export const SETTINGS_SCENARIOS: readonly Scenario[] = [providerRoundTripScenario, agentProviderKeyScenario, subscriptionStatusScenario, lockedCredentialsScenario, ownerSealedKeyScenario]
