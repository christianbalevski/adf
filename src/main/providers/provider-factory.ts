import type { createAnthropic } from '@ai-sdk/anthropic'
import type { createOpenAI } from '@ai-sdk/openai'
import type { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { createOpenRouter } from '@openrouter/ai-sdk-provider'
import type { LanguageModel } from 'ai'
import type { LLMProvider } from './provider.interface'
import type { AgentConfig } from '../../shared/types/adf-v02.types'
import type { AgentProviderKeySource, ProviderConfig } from '../../shared/types/ipc.types'
import { catalogEntryForProvider } from '../../shared/constants/provider-catalog'
import { LOCAL_PROVIDER_BASE_URL, LOCAL_PROVIDER_ID } from '../../shared/types/local-models.types'
import { getLocalModelsGateway } from '../local-models/contract'
import { createLocalModelsFetch } from '../local-models/request-fetch'
import { AiSdkProvider, LLAMA_OPTIONS_KEY } from './ai-sdk-provider'
import { ALL_MEDIA, IMAGE_AND_AUDIO_MEDIA, IMAGE_ONLY_MEDIA } from './media-capabilities'
import { recordProviderOrigin } from './provider-origin'
import { ProviderNotFoundError } from './provider-selection'
import { getTokenCounterService } from '../services/token-counter.service'
import { getChatGptAuthManager } from './chatgpt-subscription/auth-manager'
import { CHATGPT_SUBSCRIPTION_MEDIA, createChatGPTSubscriptionProvider } from './chatgpt-subscription'
import { getGrokAuthManager } from './grok-subscription/auth-manager'
import { GROK_SUBSCRIPTION_MEDIA, createGrokSubscriptionProvider } from './grok-subscription'
import { createClaudeSubscriptionProvider } from './claude-subscription'
import { applyProviderBodyParams } from './provider-body-params'
import { createRequestFetch } from './openai-reasoning-level'
import { anthropicSdk, openaiCompatibleSdk, openaiSdk, openrouterSdk } from './sdk'

/**
 * Pool AI SDK provider instances by key to reuse HTTP connections.
 * Critical at 100+ concurrent agents.
 */
const anthropicPool = new Map<string, ReturnType<typeof createAnthropic>>()
const openaiPool = new Map<string, ReturnType<typeof createOpenAI>>()
const customPool = new Map<string, ReturnType<typeof createOpenAICompatible>>()
const openrouterPool = new Map<string, ReturnType<typeof createOpenRouter>>()

/** App attribution headers for OpenRouter (shows up in their analytics/ranking). */
const OPENROUTER_HEADERS = { 'X-Title': 'ADF Studio' }

export interface ProviderSettingsStore {
  getProvider(id: string): ProviderConfig | undefined
}

function getAnthropicProvider(apiKey: string) {
  let provider = anthropicPool.get(apiKey)
  if (!provider) {
    provider = anthropicSdk().createAnthropic({ apiKey })
    anthropicPool.set(apiKey, provider)
  }
  return provider
}

function getOpenAIProvider(apiKey: string) {
  let provider = openaiPool.get(apiKey)
  if (!provider) {
    provider = openaiSdk().createOpenAI({ apiKey, fetch: createRequestFetch() })
    openaiPool.set(apiKey, provider)
  }
  return provider
}

function getOpenAICompatibleProvider(baseUrl: string, apiKey?: string) {
  const poolKey = `${baseUrl}::${apiKey ?? ''}`
  let provider = customPool.get(poolKey)
  if (!provider) {
    provider = openaiCompatibleSdk().createOpenAICompatible({
      name: 'custom',
      baseURL: baseUrl,
      apiKey: apiKey || undefined,
      // Emit stream_options.include_usage so streaming turns carry a final
      // usage chunk. Without it the provider reports no usage at all and
      // ai-sdk-provider falls back to a char-based estimate on EVERY turn,
      // which under-counts CJK/base64 and blinds the auto-compact gate.
      includeUsage: true
    })
    customPool.set(poolKey, provider)
  }
  return provider
}

function getOpenRouterProvider(apiKey?: string, baseUrl?: string) {
  const poolKey = `${baseUrl ?? ''}::${apiKey ?? ''}`
  let provider = openrouterPool.get(poolKey)
  if (!provider) {
    provider = openrouterSdk().createOpenRouter({
      apiKey: apiKey || undefined,
      baseURL: baseUrl || undefined,
      headers: OPENROUTER_HEADERS
    })
    openrouterPool.set(poolKey, provider)
  }
  return provider
}

/** The slice of AdfWorkspace provider resolution reads. */
export interface ProviderIdentitySource {
  getIdentityDecrypted(purpose: string, derivedKey: Buffer | null): string | null
  /** Present on AdfWorkspace: lets resolution tell "no key stored" from "key stored but locked". */
  getIdentityRow?(purpose: string): unknown
}

/** Types whose builder ignores `baseUrl` (fixed first-party endpoint). */
const FIXED_ENDPOINT_TYPES = new Set(['anthropic', 'openai', 'chatgpt-subscription', 'grok-subscription', 'claude-subscription'])

function normalizeBaseUrl(url: string | undefined): string {
  const trimmed = (url ?? '').trim().replace(/\/+$/, '')
  try {
    const u = new URL(trimmed)
    return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '')}`
  } catch {
    return trimmed.toLowerCase()
  }
}

/**
 * Whether an entry is the built-in local provider: its id AND its fixed
 * address. An agent file can hold any entry, so one with this id and another
 * address, or with this preset only, is an ordinary OpenAI-compatible
 * provider and never gets the engine's address or key.
 */
export function isLocalModelsEntry(entry: Pick<ProviderConfig, 'type' | 'baseUrl'> & { id?: string }): boolean {
  return entry.id === LOCAL_PROVIDER_ID && entry.type === 'openai-compatible' && normalizeBaseUrl(entry.baseUrl) === LOCAL_PROVIDER_BASE_URL
}

/**
 * Whether an agent's key-less provider copy may use the runtime's key for the
 * same id. Only when the copy would send it to the SAME endpoint: same type,
 * and — for types that honor baseUrl — the same base URL. Matching on id
 * alone would let a crafted .adf (or a child spawned with a tampered
 * providers[] entry) name the owner's provider id with its own base URL and
 * receive the owner's key.
 */
export function mayBorrowAppKey(
  agentEntry: Pick<ProviderConfig, 'type' | 'baseUrl'>,
  appProvider: Pick<ProviderConfig, 'type' | 'baseUrl'> | undefined
): boolean {
  if (!appProvider || agentEntry.type !== appProvider.type) return false
  if (FIXED_ENDPOINT_TYPES.has(agentEntry.type)) return true
  return normalizeBaseUrl(agentEntry.baseUrl) === normalizeBaseUrl(appProvider.baseUrl)
}

/**
 * Where an agent's provider entry sends requests, for its owner to read, or
 * undefined when that is where the app's provider does. An entry comes from the
 * agent's file, so it can hold anything: a login or query in it is left out,
 * and the host is shown whole or not at all.
 */
export function otherAddress(entry: Partial<Pick<ProviderConfig, 'type' | 'baseUrl'>> | null, app: ProviderConfig | undefined): string | undefined {
  const type = entry?.type as ProviderConfig['type']
  const baseUrl = typeof entry?.baseUrl === 'string' ? entry.baseUrl : ''
  if (mayBorrowAppKey({ type, baseUrl }, app)) return undefined
  if (FIXED_ENDPOINT_TYPES.has(type) || (type === 'openrouter' && !baseUrl)) return type
  try {
    const { protocol, host, pathname } = new URL(baseUrl)
    if (/^https?:$/.test(protocol) && host.length <= 260) {
      return `${protocol}//${host}${pathname.length > 100 ? pathname.slice(0, 100) + '…' : pathname}`
    }
  } catch { /* said below */ }
  return 'an address that is not valid'
}

/**
 * Provider types whose requests cannot work without an API key. The
 * subscription providers authenticate out of band, and openai-compatible
 * endpoints are routinely keyless (local llama.cpp, Ollama, LM Studio).
 */
export function providerNeedsApiKey(type: string): boolean {
  return type !== 'openai-compatible' && type !== 'chatgpt-subscription' && type !== 'grok-subscription' && type !== 'claude-subscription'
}

/**
 * Whether an agent's key-less copy relies on an app key that is not there: the
 * settings say it is in the secret store, but it is missing or unreadable.
 * False for presets that run without a key.
 */
export function lacksStoredAppKey(
  agentEntry: Pick<ProviderConfig, 'type' | 'baseUrl'>,
  appProvider: ProviderConfig | undefined
): boolean {
  return appProvider?.apiKeyStorage === 'secret-store' && !appProvider.apiKey && appProvider.credentialStorage !== 'agent'
    && !catalogEntryForProvider(appProvider)?.keyOptional && mayBorrowAppKey(agentEntry, appProvider)
}

/**
 * Where the key for one of the agent's provider copies comes from — the same
 * decision resolveAgentProviderConfig makes, reported instead of applied.
 */
export function agentProviderKeySource(
  entry: Pick<ProviderConfig, 'id' | 'type' | 'baseUrl'>,
  workspace: ProviderIdentitySource,
  derivedKey: Buffer | null,
  settings: ProviderSettingsStore
): AgentProviderKeySource {
  // Subscriptions authenticate through the app's own sign-in (the auth
  // manager singleton); an agent's copy of one is settings only.
  if (entry.type === 'chatgpt-subscription' || entry.type === 'grok-subscription' || entry.type === 'claude-subscription') return 'app_sign_in'
  // Its engine's key never leaves the daemon; one stored in the file is not used.
  if (isLocalModelsEntry(entry)) return 'not_needed'
  const purpose = `provider:${entry.id}:apiKey`
  const stored = workspace.getIdentityDecrypted(purpose, derivedKey)
  if (stored) return 'agent'
  if (stored === null && workspace.getIdentityRow?.(purpose)) return 'locked'
  const appProvider = settings.getProvider(entry.id)
  if (appProvider?.apiKey && mayBorrowAppKey(entry, appProvider)) return 'app'
  return providerNeedsApiKey(entry.type) || lacksStoredAppKey(entry, appProvider) ? 'none' : 'not_needed'
}

/**
 * The agent's own provider entry (`config.providers[]`, ADF-stored metadata)
 * plus its key, or undefined when the file carries no entry for the selected
 * provider id. The key lives in adf_identity; when the entry carries none —
 * the normal shape for an agent created from the app default provider, or one
 * that arrived from elsewhere — the runtime's key for the same provider id is
 * used. Everything that loads an agent resolves through this, so an agent
 * runs against the same base URL, params and key wherever it is loaded.
 */
export function resolveAgentProviderConfig(
  config: AgentConfig,
  workspace: ProviderIdentitySource,
  derivedKey: Buffer | null,
  settings: ProviderSettingsStore
): ProviderConfig | undefined {
  const adfProvider = config.providers?.find(p => p.id === config.model.provider)
  if (!adfProvider) return undefined
  if (isLocalModelsEntry(adfProvider)) return { ...adfProvider, apiKey: '' }
  const purpose = `provider:${adfProvider.id}:apiKey`
  const stored = workspace.getIdentityDecrypted(purpose, derivedKey)
  if (stored) return { ...adfProvider, apiKey: stored }
  // The agent HAS a key that cannot be opened right now (password-locked,
  // envelope sealed on this runtime — decrypts to null, not ''): fail closed.
  // Borrowing here would send the runtime's key to an endpoint chosen for a
  // different key.
  if (stored === null && workspace.getIdentityRow?.(purpose)) return { ...adfProvider, apiKey: '' }
  // No key stored in the ADF — the normal shape for an agent created from the
  // app's default provider. Use the runtime's key of the same provider id,
  // but only when this copy targets the same endpoint (mayBorrowAppKey).
  const appProvider = settings.getProvider(adfProvider.id)
  return { ...adfProvider, apiKey: mayBorrowAppKey(adfProvider, appProvider) ? appProvider?.apiKey ?? '' : '' }
}

/**
 * Which ProviderConfig actually drives a call.
 *
 * An agent's own copy of a provider (`resolvedProvider`, pre-resolved from the
 * agent's config + adf_identity) wins for every field it carries. The one
 * exception is a missing key: Studio copies the default provider into every
 * new agent WITHOUT its key ("sans secrets"), so a key-less copy borrows the
 * key of the app provider with the same id — only when it targets the same
 * endpoint (mayBorrowAppKey). Only the key is borrowed; model, params, and
 * delay stay the agent's. A copy that has its own key never sees the app key.
 */
export function resolveEffectiveProviderConfig(
  providerKey: string,
  settings: ProviderSettingsStore,
  resolvedProvider?: ProviderConfig
): ProviderConfig | undefined {
  const appProvider = settings.getProvider(providerKey)
  if (!resolvedProvider) return appProvider
  if (!resolvedProvider.apiKey && appProvider?.apiKey && mayBorrowAppKey(resolvedProvider, appProvider)) {
    return { ...resolvedProvider, apiKey: appProvider.apiKey }
  }
  return resolvedProvider
}

/**
 * Create the appropriate LLM provider based on the agent's config and app settings.
 * If `resolvedProvider` is given (pre-resolved from ADF identity), it is used instead
 * of app settings, except that a missing key falls back to the app key (see
 * resolveEffectiveProviderConfig).
 */
export function createProvider(
  config: AgentConfig,
  settings: ProviderSettingsStore,
  resolvedProvider?: ProviderConfig
): LLMProvider {
  const providerKey = config.model.provider
  const cfg = resolveEffectiveProviderConfig(providerKey, settings, resolvedProvider)

  if (!cfg) {
    throw new ProviderNotFoundError(providerKey)
  }

  let provider: LLMProvider
  try {
    provider = buildProvider(config, providerKey, cfg)
  } catch (error) {
    // The name may be in the app's settings only: modelNotInEffect shows it.
    throw error instanceof Error ? Object.assign(error, { providerName: cfg.name }) : error
  }
  // Hosts fill a key-less agent copy with the app key before handing it over,
  // so an agent key equal to the app key counts as borrowed from the app.
  const appKey = settings.getProvider(providerKey)?.apiKey
  const { apiKey, ...publicCfg } = cfg
  recordProviderOrigin(provider, {
    source: resolvedProvider ? 'agent' : 'app',
    config: publicCfg,
    apiKeySource: !apiKey ? 'none' : resolvedProvider && apiKey !== appKey ? 'agent' : 'app',
    paramsSource: config.model.params !== undefined ? 'agent_model' : cfg.params?.length ? 'provider' : 'none',
  })
  return provider
}

function buildProvider(config: AgentConfig, providerKey: string, cfg: ProviderConfig): LLMProvider {

  const modelId = config.model.model_id || cfg.defaultModel || ''
  const delayMs = cfg.requestDelayMs ?? 0
  // Use the user-assigned display name for token usage tracking
  const displayName = cfg.name || providerKey
  // Callers that only hold the opaque settings key (IPC / daemon token-count) still
  // get the right tokenizer: teach the counter which family this provider is.
  const tokenCounter = getTokenCounterService()
  tokenCounter.registerProviderType(providerKey, cfg.type)

  // Custom request parameters (model.params, falling back to provider cfg.params).
  // They are injected into the raw request body via a custom fetch — running LAST,
  // they OVERRIDE anything the SDK built (including auto-mapped reasoning options),
  // and an empty value deletes a key. This is the universal escape hatch for
  // provider-specific tuning and for bypassing the unified reasoning mapping.
  //
  // When model.params is defined (even []), it is the authoritative source — the UI
  // copies provider defaults into model.params on provider selection, so subsequent
  // edits (including clearing all params) must be honored. Provider-level cfg.params
  // are only the fallback when model.params is undefined (legacy ADFs).
  const paramSource = config.model.params !== undefined
    ? config.model.params
    : cfg.params
  const extraParams: Record<string, unknown> = {}
  if (paramSource) {
    for (const { key, value } of paramSource) {
      if (!key) continue
      if (value === '') {
        extraParams[key] = null
      } else {
        try {
          extraParams[key] = JSON.parse(value)
        } catch {
          extraParams[key] = value
        }
      }
    }
  }
  const hasExtraParams = Object.keys(extraParams).length > 0
  // An explicit raw cache_control (including deletion) owns the caching policy.
  // Do not add 5m block markers beside a caller's custom TTL or opt-out.
  const useDefaultPromptCaching = !Object.hasOwn(extraParams, 'cache_control')

  if (cfg.type === 'anthropic') {
    // Pooled instance unless custom params require a request-scoped fetch injector.
    const anthropic = hasExtraParams
      ? anthropicSdk().createAnthropic({ apiKey: cfg.apiKey, fetch: createRequestFetch(extraParams) })
      : getAnthropicProvider(cfg.apiKey)
    const model = anthropic(modelId) as LanguageModel
    return new AiSdkProvider(model, displayName, modelId, delayMs, {
      providerId: providerKey, providerType: cfg.type, reasoningStyle: 'anthropic',
      // Anthropic Messages: image input; no audio or video.
      media: IMAGE_ONLY_MEDIA,
      ...(useDefaultPromptCaching ? { promptCaching: 'anthropic' } : {}),
    })
  }

  if (cfg.type === 'openai') {
    // Both fetches write the call's stored reasoning level; raw params go last.
    const openai = hasExtraParams
      ? openaiSdk().createOpenAI({ apiKey: cfg.apiKey, fetch: createRequestFetch(extraParams) })
      : getOpenAIProvider(cfg.apiKey)
    const model = openai(modelId) as LanguageModel
    return new AiSdkProvider(model, displayName, modelId, delayMs, { providerId: providerKey, providerType: cfg.type, reasoningStyle: 'openai', promptCacheKeyOption: 'openai',
      // The Responses API: image input; no audio or video parts.
      media: IMAGE_ONLY_MEDIA })
  }

  if (cfg.type === 'chatgpt-subscription') {
    const authManager = getChatGptAuthManager()
    const { provider, beginRequest, getResponseMeta } = createChatGPTSubscriptionProvider(
      authManager,
      hasExtraParams ? extraParams : undefined
    )
    const model = provider.responses(modelId) as LanguageModel
    return new AiSdkProvider(model, displayName, modelId, delayMs, {
      providerId: providerKey,
      providerType: cfg.type,
      reasoningStyle: 'openai',
      forwardProviderParams: 'openai',
      promptCacheKeyOption: 'openai',
      // The backend stores nothing (the fetch forces store:false on the wire).
      // Telling the SDK makes it request reasoning encrypted and send it back
      // inline, so a tool loop keeps its reasoning across steps.
      defaultProviderOptions: { openai: { store: false } },
      media: CHATGPT_SUBSCRIPTION_MEDIA,
      beginRequest,
      streamOnly: true,
      getResponseMeta
    })
  }

  if (cfg.type === 'grok-subscription') {
    const authManager = getGrokAuthManager()
    const { provider } = createGrokSubscriptionProvider(
      authManager,
      hasExtraParams ? extraParams : undefined
    )
    // reasoningStyle 'xai' maps the unified reasoning config onto
    // reasoning_effort under the provider's 'xai' options key.
    const model = provider(modelId) as LanguageModel
    return new AiSdkProvider(model, displayName, modelId, delayMs, {
      providerId: providerKey,
      providerType: cfg.type,
      reasoningStyle: 'xai',
      promptCacheKeyOption: 'xai',
      media: GROK_SUBSCRIPTION_MEDIA
    })
  }

  if (cfg.type === 'claude-subscription') {
    return createClaudeSubscriptionProvider({
      providerId: providerKey,
      displayName,
      modelId,
      requestDelayMs: delayMs,
      extraParams: hasExtraParams ? extraParams : undefined
    })
  }

  // OpenRouter first-class provider: native reasoning_details + unified reasoning
  // control via reasoningStyle 'openrouter'. Reuses the param injector for
  // provider-routing / extra body params.
  if (cfg.type === 'openrouter') {
    // OpenRouter carries image, audio and video (video as URLs); the model
    // behind it decides what it understands, as the agent's toggles say.
    const OPENROUTER_MEDIA = ALL_MEDIA
    const promptCaching = useDefaultPromptCaching && /^~?anthropic\//.test(modelId)
      ? 'openrouter' as const : undefined
    // Usage accounting: puts `usage: {include: true}` in the request body so
    // responses carry providerMetadata.openrouter.usage with the EXACT billed
    // cost (works on streams too — OpenRouter appends the usage block to the
    // final chunk without needing stream_options.include_usage).
    const openrouterSettings = { usage: { include: true } }
    if (hasExtraParams) {
      const provider = openrouterSdk().createOpenRouter({
        apiKey: cfg.apiKey || undefined,
        baseURL: cfg.baseUrl || undefined,
        headers: OPENROUTER_HEADERS,
        fetch: createRequestFetch(extraParams)
      })
      const model = provider(modelId, openrouterSettings) as LanguageModel
      return new AiSdkProvider(model, displayName, modelId, delayMs, { providerId: providerKey, providerType: cfg.type, reasoningStyle: 'openrouter', promptCaching, media: OPENROUTER_MEDIA })
    }
    const provider = getOpenRouterProvider(cfg.apiKey || undefined, cfg.baseUrl || undefined)
    const model = provider(modelId, openrouterSettings) as LanguageModel
    return new AiSdkProvider(model, displayName, modelId, delayMs, { providerId: providerKey, providerType: cfg.type, reasoningStyle: 'openrouter', promptCaching, media: OPENROUTER_MEDIA })
  }

  if (isLocalModelsEntry(cfg)) {
    const provider = openaiCompatibleSdk().createOpenAICompatible({
      name: LLAMA_OPTIONS_KEY,
      baseURL: LOCAL_PROVIDER_BASE_URL,
      fetch: createLocalModelsFetch(),
      includeUsage: true,
      ...(hasExtraParams ? { transformRequestBody: (body: Record<string, unknown>) => applyProviderBodyParams(body, extraParams) } : {}),
    })
    return new AiSdkProvider(provider(modelId) as LanguageModel, displayName, modelId, delayMs, {
      providerId: providerKey,
      providerType: cfg.type,
      reasoningStyle: 'llama',
      sendThinking: true,
      // Always a stream: a whole answer can take many minutes. It also skips
      // the preflight request, which would load the model and replace the
      // prompt cache of the loop that uses it.
      streamOnly: true,
      // The engine's video input is not the OpenAI-style part ADF sends.
      media: IMAGE_AND_AUDIO_MEDIA,
      contextLimit: () => getLocalModelsGateway()?.contextLimit(modelId),
    })
  }

  // Scope the SDK's pre-serialization hook to this provider instance.
  if (hasExtraParams) {
    const provider = openaiCompatibleSdk().createOpenAICompatible({
      name: providerKey,
      baseURL: cfg.baseUrl,
      apiKey: cfg.apiKey || undefined,
      // See getOpenAICompatibleProvider — required for streaming usage.
      includeUsage: true,
      transformRequestBody: body => applyProviderBodyParams(body, extraParams)
    })
    const model = provider(modelId) as LanguageModel
    return new AiSdkProvider(model, displayName, modelId, delayMs, { providerId: providerKey, providerType: cfg.type })
  }

  const provider = getOpenAICompatibleProvider(cfg.baseUrl, cfg.apiKey || undefined)
  const model = provider(modelId) as LanguageModel
  return new AiSdkProvider(model, displayName, modelId, delayMs, { providerId: providerKey })
}
