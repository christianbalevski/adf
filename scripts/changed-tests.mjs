// The test files that import, directly or not, a file changed since `base`
// (committed, staged, unstaged or new). Returns null when all tests must run.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { build } from 'esbuild'

const TEST = /\.test\.tsx?$/
/** These change how every test runs. */
const EVERYTHING = /^(package(-lock)?\.json|vitest\.[^/]+\.ts|tsconfig[^/]*\.json|tests\/[^/]+\.setup\.ts|tests\/tui\/[^/]+\.setup\.ts)$/

const git = (...args) => execFileSync('git', args, { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, windowsHide: true })
  .split('\0').filter(Boolean)

/** Everything that is not code (styles, images, ?raw files) is a leaf of the graph. */
const leaves = {
  name: 'leaves',
  setup(b) {
    b.onResolve({ filter: /\?/ }, ({ path, resolveDir }) => ({ path: resolve(resolveDir, path.replace(/\?.*/, '')), namespace: 'file' }))
    b.onLoad({ filter: /./ }, ({ path }) => (/\.([cm]?[jt]sx?|json)$/.test(path) ? undefined : { contents: '', loader: 'empty' }))
  },
}

export async function changedTests(base) {
  const changed = new Set([
    ...git('diff', '--name-only', '--no-renames', '-z', base),
    ...git('ls-files', '--others', '--exclude-standard', '-z'),
  ])
  if ([...changed].some((file) => EVERYTHING.test(file))) return null

  const tests = [...git('ls-files', '-z', 'tests'), ...changed]
    .filter((file, i, all) => TEST.test(file) && !file.startsWith('tests/studio-daemon/') && all.indexOf(file) === i && existsSync(file))
  const { metafile } = await build({
    entryPoints: tests, bundle: true, splitting: true, format: 'esm', platform: 'node', packages: 'external',
    metafile: true, write: false, outdir: 'out', logLevel: 'silent', plugins: [leaves],
    alias: { '@shared': './src/shared', '@': './src/renderer' },
  })

  const importers = new Map()
  for (const [file, { imports }] of Object.entries(metafile.inputs)) {
    for (const { path, external } of imports) if (!external) importers.set(path, [...(importers.get(path) ?? []), file])
  }
  const reached = new Set(changed)
  for (const file of reached) for (const importer of importers.get(file) ?? []) reached.add(importer)
  return tests.filter((file) => reached.has(file))
}
