import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { MAIN_STATES } from './timer-ui-parity-grid.cases'

it.each(MAIN_STATES)('main state %s has a grid file', (state) => {
  expect(existsSync(join(__dirname, `timer-ui-parity-grid.${state}.test.ts`))).toBe(true)
})
