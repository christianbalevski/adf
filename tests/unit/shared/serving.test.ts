import { describe, expect, it } from 'vitest'
import { servesHomepage, servesHttp } from '../../../src/shared/utils/serving'

describe('servesHomepage', () => {
  it('shows Website only when a browser can request an agent homepage', () => {
    expect(servesHomepage(undefined)).toBe(false)
    expect(servesHomepage({ public: { enabled: true } })).toBe(true)
    expect(servesHomepage({ shared: { enabled: true, patterns: ['**'] } })).toBe(false)
    expect(servesHomepage({ api: [{ method: 'POST', path: '/', lambda: 'submit' }] })).toBe(false)
    const get = (path: string) => servesHomepage({ api: [{ method: 'GET', path, lambda: 'page' }] })
    for (const path of ['/', '', '*', '/*', '/:slug']) expect(get(path)).toBe(true)
    for (const path of ['/reports', 'api/*', '/:id/report']) expect(get(path)).toBe(false)
  })
})

describe('servesHttp', () => {
  it('a public or shared page, or API routes', () => {
    expect(servesHttp(undefined)).toBe(false)
    expect(servesHttp({} as never)).toBe(false)
    expect(servesHttp({ public: { enabled: true } } as never)).toBe(true)
    expect(servesHttp({ public: { enabled: false }, shared: { enabled: true } } as never)).toBe(true)
    expect(servesHttp({ api: [{ method: 'GET', path: '/x' }] } as never)).toBe(true)
    expect(servesHttp({ public: { enabled: false }, api: [] } as never)).toBe(false)
  })
})
