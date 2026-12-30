/**
 * Requests to Hugging Face: model lists, file lists and parts of files. Nothing
 * about the user or the machine is sent. The token goes to huggingface.co only,
 * not to the storage hosts it redirects to.
 */
import { LocalModelsError } from '../contract'
import type { ReadRange } from './gguf'

const ORIGIN = 'https://huggingface.co'
const USER_AGENT = 'local-models-catalog'
const TIMEOUT_MS = 20_000
const CACHE_MS = 5 * 60_000
const CACHE_ENTRIES = 200
const MAX_REDIRECTS = 5

export interface HuggingFaceDeps {
  fetch: typeof fetch
  getToken: () => string | undefined | Promise<string | undefined>
}

export interface HuggingFace {
  /** GET `path` as JSON. `next` is the cursor of the next page. */
  json(path: string): Promise<{ body: unknown; next?: string }>
  /** Reads parts of a file of a repository. */
  file(repo: string, path: string): ReadRange
  /** Runs `load` once for `key` and keeps the result for some minutes. */
  cached<T>(key: string, load: () => Promise<T>): Promise<T>
}

export function createHuggingFace({ fetch, getToken }: HuggingFaceDeps): HuggingFace {
  const cache = new Map<string, { at: number; value: Promise<unknown> }>()
  let cacheToken: string | undefined

  async function get(url: string, headers: Record<string, string>): Promise<Response> {
    const token = await getToken()
    const signal = AbortSignal.timeout(TIMEOUT_MS)
    let target = new URL(url)
    for (let i = 0; i <= MAX_REDIRECTS; i++) {
      let response: Response
      try {
        response = await fetch(target.href, {
          redirect: 'manual',
          signal,
          headers: {
            ...headers,
            'user-agent': USER_AGENT,
            ...(token && target.origin === ORIGIN ? { authorization: `Bearer ${token}` } : {}),
          },
        })
      } catch {
        throw unreachable()
      }
      const location = response.headers.get('location')
      if (response.status < 300 || response.status >= 400 || !location) return check(response, Boolean(token))
      await response.body?.cancel()
      target = new URL(location, target)
      if (target.protocol !== 'https:') break
    }
    throw new LocalModelsError('network', 'Hugging Face sent an answer that could not be read. Try again later.')
  }

  async function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const token = await getToken()
    // Another token can see other repositories.
    if (token !== cacheToken) cache.clear()
    cacheToken = token
    const now = Date.now()
    const known = cache.get(key)
    if (known && now - known.at < CACHE_MS) return known.value as Promise<T>
    const value = load()
    cache.delete(key)
    cache.set(key, { at: now, value })
    if (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value!)
    value.catch(() => { if (cache.get(key)?.value === value) cache.delete(key) })
    return value
  }

  return {
    cached,
    json: (path) => cached(path, async () => {
      const response = await get(ORIGIN + path, { accept: 'application/json' })
      try {
        return { body: await response.json(), next: nextCursor(response.headers.get('link')) }
      } catch {
        throw unreachable()
      }
    }),
    file: (repo, path) => async (offset, length) => {
      const url = `${ORIGIN}/${repo}/resolve/main/${path.split('/').map(encodeURIComponent).join('/')}`
      const response = await get(url, { range: `bytes=${offset}-${offset + length - 1}` })
      // Without range support the answer is the whole file.
      if (response.status !== 206 || Number(response.headers.get('content-length')) > length) {
        await response.body?.cancel()
        throw new LocalModelsError('network', 'Hugging Face did not send the start of the model file. Try again later.')
      }
      try {
        return new Uint8Array(await response.arrayBuffer())
      } catch {
        throw unreachable()
      }
    },
  }
}

function unreachable(): LocalModelsError {
  return new LocalModelsError('network', 'Hugging Face cannot be reached. Check the internet connection and try again.')
}

async function check(response: Response, hasToken: boolean): Promise<Response> {
  if (response.ok) return response
  await response.body?.cancel()
  const { status, headers } = response
  if (status === 429) {
    const seconds = Number(headers.get('retry-after') ?? /\bt=(\d+)/.exec(headers.get('ratelimit') ?? '')?.[1])
    const wait = seconds > 0 ? `Try again in ${seconds < 90 ? `${seconds} seconds` : `${Math.ceil(seconds / 60)} minutes`}` : 'Try again later'
    throw new LocalModelsError('network', `Hugging Face has a request limit and it is reached. ${wait}${hasToken ? '.' : ', or store a token for a higher limit.'}`)
  }
  // Without a token, Hugging Face answers 401 for a repository that does not exist.
  if (status === 404 || (status === 401 && !hasToken)) throw new LocalModelsError('model_not_found', 'Hugging Face has no such repository, or it needs a token.')
  if (status === 401) throw new LocalModelsError('gated', 'Hugging Face refused the token. Store a valid one.')
  if (status === 403) throw new LocalModelsError('gated', 'This repository needs access. Accept its terms on Hugging Face and store a token.')
  throw new LocalModelsError('network', `Hugging Face answered with error ${status}. Try again later.`)
}

/** The cursor in `Link: <https://…&cursor=…>; rel="next"`. */
function nextCursor(link: string | null): string | undefined {
  const url = /<([^>]+)>;\s*rel="next"/.exec(link ?? '')?.[1]
  if (!url || !URL.canParse(url)) return undefined
  return new URL(url).searchParams.get('cursor') ?? undefined
}
