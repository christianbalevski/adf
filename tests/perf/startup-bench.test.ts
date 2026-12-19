import { describe, it, expect } from 'vitest'
import { execFileSync } from 'child_process'
import { join } from 'path'

/**
 * Startup cost of modules the daemon and Studio main load at boot
 * (opt-in: RUN_BENCH=1). Each module is required in a fresh child process
 * (TypeScript through tsx), so the number is a cold load: the module, its
 * imports, and whatever packages they require at load time. The second
 * column says whether the module still requires its heavy dependency then.
 * Same file on origin/main and on a branch gives comparable numbers.
 *
 * electron-updater is not here: it needs Electron's app module. Measure it
 * in a Studio launch.
 */

const RUN = process.env.RUN_BENCH === '1'
const ROOT = join(__dirname, '..', '..')
const RUNS = 5

/** Module → the package it used to require at load time. */
const MODULES: Record<string, string> = {
  'src/main/providers/claude-subscription/session.ts': '@modelcontextprotocol/sdk/server/mcp.js',
  'src/main/services/mcp-client-manager.ts': '@modelcontextprotocol/sdk/client',
  'src/main/runtime/ts-transpiler.ts': 'sucrase',
  'src/main/crypto/mnemonic-identity.ts': '@scure/bip39',
  'src/main/crypto/message-crypto.ts': '@noble/curves/ed25519.js',
  'src/main/services/mdns-service.ts': 'bonjour-service',
}

const CHILD = `
const { register } = require('tsx/cjs/api')
register({ tsconfig: ${JSON.stringify(join(ROOT, 'tsconfig.node.json'))} })
const Module = require('module')
const requested = new Set()
const load = Module._load
Module._load = function (request) { requested.add(request); return load.apply(this, arguments) }
const start = performance.now()
require(process.argv[1])
process.stdout.write(JSON.stringify({ ms: performance.now() - start, requested: [...requested] }))
`

function coldLoad(file: string): { ms: number; requested: string[] } {
  const out = execFileSync(process.execPath, ['-e', CHILD, join(ROOT, file)], {
    cwd: ROOT,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    windowsHide: true,
  })
  return JSON.parse(out) as { ms: number; requested: string[] }
}

describe.skipIf(!RUN)('startup: cold module load', () => {
  it('reports the cold load of each boot-time module', () => {
    for (const [file, heavy] of Object.entries(MODULES)) {
      coldLoad(file) // warm tsx's transform cache
      const runs = Array.from({ length: RUNS }, () => coldLoad(file))
      const ms = runs.map((r) => r.ms).sort((a, b) => a - b)[RUNS >> 1]
      const loadsHeavy = runs[0].requested.includes(heavy)
      if (heavy.startsWith('@modelcontextprotocol/sdk/')) {
        expect(runs[0].requested.filter(id => id.includes('@modelcontextprotocol/sdk/')), file).toEqual([])
      }
      console.log(`[bench] ${file}: ${ms.toFixed(1)} ms (median of ${RUNS}); requires ${heavy} at load: ${loadsHeavy}`)
    }
  }, 300_000)
})
