/**
 * AsyncLocalStorage execution-context tests.
 * The dev-mode assertion for "system:unknown" outside any wrap is covered
 * indirectly — if it fires spuriously, other tests will break.
 */

import { describe, it, expect } from 'vitest'
import { withSource, withCalledLambda, lambdaOrigins, currentSource, currentAgentId, currentSourceOrUnknown } from '../../src/main/runtime/execution-context'

describe('execution-context', () => {
  it('withSource establishes the context for the sync duration of the callback', () => {
    withSource('agent:t1', 'agent-1', () => {
      expect(currentSource()).toBe('agent:t1')
      expect(currentAgentId()).toBe('agent-1')
    })
  })

  it('withSource preserves context across async boundaries inside the callback', async () => {
    await withSource('lambda:foo.ts:bar', 'agent-1', async () => {
      expect(currentSource()).toBe('lambda:foo.ts:bar')
      await new Promise(r => setTimeout(r, 1))
      expect(currentSource()).toBe('lambda:foo.ts:bar')
    })
  })

  it('nested withSource — innermost wins', () => {
    withSource('agent:outer', 'a', () => {
      expect(currentSource()).toBe('agent:outer')
      withSource('lambda:inner', 'a', () => {
        expect(currentSource()).toBe('lambda:inner')
      })
      expect(currentSource()).toBe('agent:outer')
    })
  })

  it('currentSourceOrUnknown returns system:unknown outside any wrap without throwing', () => {
    // Runs at the top level — no context. Dev-mode currentSource() would throw.
    expect(currentSourceOrUnknown()).toBe('system:unknown')
  })

  it('withSource accepts no agentId variant', () => {
    withSource('system:daemon', () => {
      expect(currentSource()).toBe('system:daemon')
      expect(currentAgentId()).toBeUndefined()
    })
  })

  describe('lambda origins (exclude_own_origin across sys_lambda)', () => {
    it('withSource inside a lambda context starts a new chain: no origins', () => {
      withSource('lambda:tap.ts:on', 'a1', () =>
        withSource('lambda:ws.ts:onMessage', 'a1', () => { expect(lambdaOrigins()).toEqual([]) }))
    })

    it('withCalledLambda keeps the callers, two levels deep', () => {
      withSource('lambda:tap.ts:on', 'a1', () =>
        withCalledLambda('lambda:x.ts:run', 'a1', () => {
          expect(lambdaOrigins()).toEqual(['lambda:tap.ts:on'])
          withCalledLambda('lambda:y.ts:run', 'a1', () => {
            expect(currentSource()).toBe('lambda:y.ts:run')
            expect(lambdaOrigins()).toEqual(['lambda:tap.ts:on', 'lambda:x.ts:run'])
          })
        }))
    })

    it('withCalledLambda from a turn, or for another agent, carries nothing', () => {
      withSource('agent:t1', 'a1', () => withCalledLambda('lambda:x.ts:run', 'a1', () => { expect(lambdaOrigins()).toEqual([]) }))
      withSource('lambda:tap.ts:on', 'a1', () => withCalledLambda('lambda:x.ts:run', 'a2', () => { expect(lambdaOrigins()).toEqual([]) }))
    })

    it('a callback registered inside a called lambda (a ws handler) runs its lambda with no origins', async () => {
      let fire: () => void = () => {}
      withSource('lambda:tap.ts:on', 'a1', () => withCalledLambda('lambda:x.ts:run', 'a1', () => {
        // Like ws_connect: the socket's handler keeps this async context.
        fire = () => withSource('lambda:ws.ts:onMessage', 'a1', () => { expect(lambdaOrigins()).toEqual([]) })
      }))
      const later = new Promise<void>(resolve => withSource('lambda:tap.ts:on', 'a1', () =>
        setTimeout(() => withSource('lambda:ws.ts:onMessage', 'a1', () => { expect(lambdaOrigins()).toEqual([]); resolve() }), 5)))
      fire()
      await later
    })
  })
})
