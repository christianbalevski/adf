// The /local-models routes over the in-memory local models of the CLI tests,
// as a chainable fetch wrapper; GET /runtime/providers gains the built-in one, or has no other (`onlyProvider`).

import { LOCAL_MODELS_ROUTES } from '../../../src/shared/daemon-client/local-models'
import { LOCAL_PROVIDER_BASE_URL, type LocalModelsOp } from '../../../src/shared/types/local-models.types'
import type { FakeLocalModels } from '../../unit/local-models/cli-fixture'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

export function createLocalModelsFetch(fake: FakeLocalModels, next: typeof fetch, onlyProvider = false): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    const method = (init?.method ?? 'GET').toUpperCase()
    if (url.pathname === '/runtime/providers' && method === 'GET') {
      const body = await (await next(input, init)).json() as { providers: unknown[] }
      const installed = fake.state.models.find(m => m.status !== 'downloading' && m.status !== 'paused')
      if (onlyProvider) body.providers = []
      body.providers.unshift({ id: 'local', type: 'openai-compatible', preset: 'local-models', name: 'Local models', baseUrl: LOCAL_PROVIDER_BASE_URL, defaultModel: installed?.id ?? '', hasApiKey: false, credentialStorage: 'app', params: [] })
      return json(200, body)
    }
    if (onlyProvider && url.pathname === '/runtime/auth') return json(200, { ...await (await next(input, init)).json() as object, providers: [] })
    if (url.pathname === '/runtime/models' && url.searchParams.get('provider') === 'local') return json(200, { provider: 'local', models: fake.state.models.map(m => m.id) })
    const found = Object.entries(LOCAL_MODELS_ROUTES).find(([, r]) => r.method === method && r.path === url.pathname)
    if (!found) return next(input, init)
    const args = found[1].args === 'query' ? Object.fromEntries(url.searchParams) : found[1].args === 'body' ? JSON.parse(String(init?.body)) : undefined
    try {
      return json(200, await (fake.call as (op: LocalModelsOp, args?: unknown) => Promise<unknown>)(found[0] as LocalModelsOp, args))
    } catch (err) {
      return json(409, { error: err instanceof Error ? err.message : String(err), code: 'bad_request' })
    }
  }) as typeof fetch
}
