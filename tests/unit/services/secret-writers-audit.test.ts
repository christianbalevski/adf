import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/** Which modules of src/main may write Studio's and the daemon's secret keys. */
const SRC = resolve(__dirname, '../../../src')
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []))
}
const sources = files(join(SRC, 'main')).map((path) => ({ path: relative(SRC, path).replace(/\\/g, '/'), text: readFileSync(path, 'utf-8') }))

describe('secret writers', () => {
  it('setSecret is called only from the identity service', () => {
    const callers = sources.filter((f) => /\.setSecret\(/.test(f.text)).map((f) => f.path).sort()
    expect(callers).toEqual(['main/services/owner-identity.service.ts'])
  })

  it('no module but the handover writes a secret key into the settings data directly', () => {
    const raw = /(\[\s*(MCP_OAUTH_SETTINGS_KEY|'ownerMnemonic'|'runtimePrivateKey'|'runtimeEncPrivateKey')\s*\]\s*=)|(\.set\(\s*(MCP_OAUTH_SETTINGS_KEY|'ownerMnemonic'|'runtimePrivateKey'|'runtimeEncPrivateKey')\b)/
    const writers = sources.filter((f) => raw.test(f.text)).map((f) => f.path).sort()
    expect(writers).toEqual([])
  })
})
