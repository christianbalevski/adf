import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, it } from 'vitest'
import { CodeSandboxService } from '../../../src/main/runtime/code-sandbox'

// ADF's data folder may be behind a link, as the temporary folder of macOS is.
const dir = mkdtempSync(join(tmpdir(), 'adf-sandbox-link-'))
const sandbox = new CodeSandboxService()
afterAll(() => {
  sandbox.destroyAll()
  rmSync(dir, { recursive: true, force: true })
})

function addModule(folder: string, code: string): void {
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'package.json'), '{"main":"index.js"}')
  writeFileSync(join(folder, 'index.js'), code)
}
const load = (name: string) => sandbox.execute('agent-1', `return await __require('${name}')`, 15_000)

it('loads packages from a folder that is reached through a link', async () => {
  mkdirSync(join(dir, 'data'))
  symlinkSync(join(dir, 'data'), join(dir, 'link'), 'junction')
  // The folder is there from the first install on.
  sandbox.setUserPackages(join(dir, 'link', 'packages'), ['answer', 'outside'])
  addModule(join(dir, 'data', 'packages', 'node_modules', 'answer'), 'module.exports = 42')
  expect(await load('answer')).toMatchObject({ result: '42' })

  // A link inside the folder does not open what it leads to.
  addModule(join(dir, 'data', 'elsewhere'), 'module.exports = "read"')
  symlinkSync(join(dir, 'data', 'elsewhere'), join(dir, 'data', 'packages', 'node_modules', 'outside'), 'junction')
  expect(await load('outside')).toMatchObject({ errorCode: 'ERR_ACCESS_DENIED' })
}, 30_000)
