// npm test                    the full suite, in several Vitest processes
// npm test -- <vitest args>   one Vitest process with these arguments
// npm run test:changed        the tests that import a file changed since main
//
// One Vitest process serves modules to all its workers from a single thread,
// which limits it long before a large machine runs out of cores. So the suite
// is sharded over processes here, as CI shards it over runners. The timing
// project runs afterwards, alone: its tests measure latency.
import { execFileSync, spawn } from 'node:child_process'
import { availableParallelism } from 'node:os'
import { fileURLToPath } from 'node:url'

const vitest = fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url))
const args = process.argv.slice(2)

function run(vitestArgs, { buffer = false, env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [vitest, 'run', ...vitestArgs], {
      stdio: buffer ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      env: { ...process.env, ...env },
      windowsHide: true,
    })
    const output = []
    child.stdout?.on('data', (chunk) => output.push(chunk))
    child.stderr?.on('data', (chunk) => output.push(chunk))
    child.on('close', (code) => {
      if (buffer) process.stdout.write(Buffer.concat(output))
      resolve(code ?? 1)
    })
  })
}

/** Where this branch left main, so committed and uncommitted changes both count. */
function branchPoint() {
  for (const main of ['origin/main', 'main']) {
    try {
      return execFileSync('git', ['merge-base', 'HEAD', main], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim()
    } catch { /* no such branch here */ }
  }
  return 'HEAD'
}

async function runAll(selection) {
  const cores = availableParallelism()
  const processes = Math.min(3, Math.max(1, Math.floor(cores / 8)))
  const workers = Math.min(6, Math.max(1, Math.floor((cores - 1) / processes)))
  // tests/studio-daemon needs a current build and Electron; CI runs it on its own.
  const env = { STUDIO_DAEMON_EXCLUDE: '1' }
  const common = [...selection, '--passWithNoTests', '--reporter=dot', '--silent=passed-only']
  const started = Date.now()
  console.log(`Running ${processes} Vitest process(es) with ${workers} workers each. Output follows as each one ends.`)
  const codes = await Promise.all(Array.from({ length: processes }, (_, i) =>
    run([...common, '--project=unit', '--project=tui', `--shard=${i + 1}/${processes}`, `--maxWorkers=${workers}`], { buffer: true, env })))
  codes.push(await run([...common, '--project=timing'], { buffer: true, env }))
  const failed = codes.some((code) => code !== 0)
  console.log(`${failed ? 'FAILED' : 'Passed'} in ${Math.round((Date.now() - started) / 1000)}s.`)
  return failed ? 1 : 0
}

if (args[0] === '--since-main') process.exitCode = await runAll(['--changed', branchPoint()])
else process.exitCode = args.length === 0 ? await runAll([]) : await run(args)
