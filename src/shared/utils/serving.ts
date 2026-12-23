import type { ServingConfig } from '../types/adf-v02.types'

/** The Website chip opens GET /agents/<handle>/. Shared files require a
 * nonempty path. The mesh router matches the root as one empty segment. */
export function servesHomepage(serving: ServingConfig | undefined): boolean {
  return !!(serving?.public?.enabled || serving?.api?.some(route => {
    if (route.method !== 'GET') return false
    const path = route.path.replace(/^\/+/, '')
    return !path || path === '*' || (path.startsWith(':') && !path.includes('/'))
  }))
}

/** Whether the agent serves anything over HTTP: a public or shared page, or API routes. */
export function servesHttp(serving: ServingConfig | undefined): boolean {
  return !!(serving?.public?.enabled || serving?.shared?.enabled || (serving?.api && serving.api.length > 0))
}
