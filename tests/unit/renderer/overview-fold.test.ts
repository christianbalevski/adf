import { expect, it } from 'vitest'
import { CHAT_MIN_WIDTH, overviewFolds, UNFOLD_MARGIN } from '../../../src/renderer/components/layout/overview-fold'

const DOCK = 380
/** A workspace that leaves the chat this width beside the dock and its handle. */
const workspace = (chat: number) => chat + DOCK + 4

it('folds the Overview when the chat gets too narrow, and unfolds only with some width to spare', () => {
  expect(overviewFolds(workspace(CHAT_MIN_WIDTH), DOCK, false)).toBe(false)
  expect(overviewFolds(workspace(CHAT_MIN_WIDTH - 1), DOCK, false)).toBe(true)
  expect(overviewFolds(workspace(CHAT_MIN_WIDTH + UNFOLD_MARGIN - 1), DOCK, true)).toBe(true)
  expect(overviewFolds(workspace(CHAT_MIN_WIDTH + UNFOLD_MARGIN), DOCK, true)).toBe(false)
})
