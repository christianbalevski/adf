import { afterEach, describe, expect, it, vi } from 'vitest'
import { backoffDelay } from '../../../src/main/utils/backoff'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('backoffDelay', () => {
  it('doubles per attempt up to the cap', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    expect([0, 1, 2, 3, 4, 5].map((attempt) => backoffDelay(attempt, 5000, 60_000)))
      .toEqual([5000, 10_000, 20_000, 40_000, 60_000, 60_000])
  })

  it('shortens each delay by up to 20%, never lengthens it', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999)
    expect(backoffDelay(0, 5000, 60_000)).toBe(4001)
    expect(backoffDelay(9, 5000, 60_000)).toBe(48_012)
  })
})
