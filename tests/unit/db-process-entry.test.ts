import { describe, it, expect } from 'vitest'
import { existsSync } from 'fs'
import type { UserConfig } from 'electron-vite'
import config from '../../electron.vite.config'

/** Without this file every slow db_query and db_execute runs on the event loop. */
describe('the Electron build', () => {
  it('contains the process that runs SQL (src/main/adf/db-process.ts)', () => {
    const { main } = (config as (env: { mode: string; command: 'build' }) => UserConfig)({ mode: 'adf-daemon', command: 'build' })
    const input = (main as { build: { rollupOptions: { input: Record<string, string> } } }).build.rollupOptions.input
    expect(input).toHaveProperty('db-process')
    expect(existsSync(input['db-process'])).toBe(true)
  })
})
