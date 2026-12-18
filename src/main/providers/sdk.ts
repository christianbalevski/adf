/*
 * The AI SDK and each provider SDK load on first use, not at startup: `ai`
 * takes ~60 ms and each provider SDK 8-14 ms, and most runtimes use one or two
 * providers. A sync require, because building a provider is sync. Main and the
 * daemon are CJS bundles with deps external; the npm bundle wraps a required
 * module so that it also runs on first use. Node caches the module.
 * vi.mock does not reach a require(): tests stub fetch and read the wire.
 */

export const aiSdk = () => require('ai') as typeof import('ai')
export const anthropicSdk = () => require('@ai-sdk/anthropic') as typeof import('@ai-sdk/anthropic')
export const openaiSdk = () => require('@ai-sdk/openai') as typeof import('@ai-sdk/openai')
export const openaiCompatibleSdk = () => require('@ai-sdk/openai-compatible') as typeof import('@ai-sdk/openai-compatible')
export const openrouterSdk = () => require('@openrouter/ai-sdk-provider') as typeof import('@openrouter/ai-sdk-provider')
