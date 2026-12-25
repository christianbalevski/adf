import { describe, it, expect, afterEach } from 'vitest'
import { markChildTrusted, setChildTrustRegistrar } from '../../../src/main/runtime/child-trust'
import { AgentReviews } from '../../../src/main/services/agent-review'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'

const child = { id: 'child-1', name: 'agent-1' } as AgentConfig

describe('child-trust', () => {
  afterEach(() => setChildTrustRegistrar(null))

  it('is a safe no-op before registration', () => {
    expect(() => markChildTrusted(child, 'child-1.adf')).not.toThrow()
  })

  it('marks a spawned child reviewed through the registrar, host-independently', () => {
    let stored: unknown = []
    const reviews = new AgentReviews({ get: () => stored, set: (_key, value) => { stored = value } })
    setChildTrustRegistrar((cfg, filePath) => reviews.accept(cfg, filePath))
    expect(reviews.covers(child, 'child-1.adf')).toBe(false)
    markChildTrusted(child, 'child-1.adf')
    expect(reviews.covers(child, 'child-1.adf')).toBe(true)
  })

  it('swallows registrar errors so child creation never fails on review bookkeeping', () => {
    setChildTrustRegistrar(() => { throw new Error('store down') })
    expect(() => markChildTrusted(child, 'child-1.adf')).not.toThrow()
  })
})
