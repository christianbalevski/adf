/**
 * Guard (tracker W2-C): agents run in the ADF daemon only. Studio main's
 * module graph (src/main/index.ts and every daemon-mode module) must not
 * load the agent runtime, the container service or SQLite. Each is replaced
 * by a module that throws when loaded; the imports must still succeed.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', async () => (await import('./daemon-mode-electron')).electronStub.module)

const { refuse } = vi.hoisted(() => ({
  refuse: (name: string) => () => { throw new Error(`daemon mode loaded the runtime module ${name}`) },
}))
vi.mock('../../src/main/runtime/runtime-service', refuse('runtime-service'))
vi.mock('../../src/main/runtime/agent-executor', refuse('agent-executor'))
vi.mock('../../src/main/runtime/approval-hub', refuse('approval-hub'))
vi.mock('../../src/main/runtime/sandbox-host', refuse('sandbox-host'))
vi.mock('../../src/main/runtime/mesh-manager', refuse('mesh-manager'))
vi.mock('../../src/main/services/podman.service', refuse('podman.service'))
vi.mock('../../src/main/adf/adf-database', refuse('adf-database'))
vi.mock('better-sqlite3', refuse('better-sqlite3'))

const DAEMON_MODE_DIR = join(__dirname, '..', '..', 'src', 'main', 'backend', 'daemon-mode')

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [])
}

describe('Studio main loads no agent runtime', () => {
  it('the refusal works: loading a runtime module fails', async () => {
    await expect(import('../../src/main/runtime/runtime-service')).rejects.toThrow()
    await expect(import('better-sqlite3')).rejects.toThrow()
  })

  it('imports every daemon-mode module with the runtime refused', async () => {
    const failures: string[] = []
    for (const file of files(DAEMON_MODE_DIR)) {
      try {
        for (let attempt = 1; ; attempt++) {
          try {
            await import(/* @vite-ignore */ file)
            break
          } catch (err) {
            // vitest's transform cache on Windows: a concurrent rename races (EPERM); not this test's subject.
            const cacheRace = err instanceof Error && /EPERM: operation not permitted, rename .*[\\/]ssr[\\/]/.test(err.message)
            if (!cacheRace || attempt === 3) throw err
            await new Promise((r) => setTimeout(r, 100 * attempt))
          }
        }
      } catch (err) {
        const cause = (err as { cause?: unknown }).cause
        failures.push(`${relative(DAEMON_MODE_DIR, file)}: ${err instanceof Error ? err.message : String(err)}${cause instanceof Error ? ` (${cause.message})` : ''}`)
      }
    }
    expect(failures).toEqual([])
  }, 60_000)

  it('no module src/main/index.ts reaches, statically or dynamically, is the runtime or loads SQLite', () => {
    const root = join(__dirname, '..', '..', 'src')
    const forbidden = /[\\/]main[\\/](?:runtime[\\/](?:runtime-service|agent-executor|approval-hub|sandbox-host|mesh-manager|agent-runtime-builder)|services[\\/]podman\.service|adf[\\/]adf-database|daemon[\\/](?:index|http-api))\.ts$/
    const via = new Map<string, string | null>([[join(root, 'main', 'index.ts'), null]])
    const bad: string[] = []
    for (const [file] of via) {
      // Transpiled: type-only imports are gone, as in the build.
      const text = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, removeComments: true } }).outputText
      const specs = [
        ...[...text.matchAll(/^(?:import|export)\s+(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/gm)].map((m) => m[1]),
        ...[...text.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]),
      ]
      for (const spec of specs) {
        if (spec === 'better-sqlite3') bad.push(`${relative(root, file)} imports better-sqlite3`)
        if (!spec.startsWith('.')) continue
        const base = join(file, '..', spec)
        const target = [`${base}.ts`, join(base, 'index.ts'), base].find((p) => p.endsWith('.ts') && existsSync(p))
        if (!target || via.has(target)) continue
        via.set(target, file)
        if (!forbidden.test(target)) continue
        const chain = [target]
        for (let at: string | null | undefined = file; at; at = via.get(at)) chain.push(at)
        bad.push(chain.reverse().map((p) => relative(root, p)).join(' → '))
      }
    }
    expect(via.size).toBeGreaterThan(100)
    expect(bad).toEqual([])
  }, 60_000)
})
