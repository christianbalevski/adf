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
import { changedTests } from './changed-tests.mjs'
import { timingTests } from './timing-tests.mjs'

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

/** Run `files`, or every test when it is null. */
async function runAll(files) {
  const cores = availableParallelism()
  const parallel = files?.filter((file) => !timingTests.includes(file))
  const timing = files?.filter((file) => timingTests.includes(file))
  // Starting a process takes seconds: use one for every 20 files, up to the machine's share.
  const processes = Math.min(3, Math.max(1, Math.floor(cores / 8)), Math.max(1, Math.ceil((parallel?.length ?? Infinity) / 20)))
  const workers = Math.min(6, Math.max(1, Math.floor((cores - 1) / processes)))
  // tests/studio-daemon needs a current build and Electron; CI runs it on its own.
  const options = { buffer: true, env: { STUDIO_DAEMON_EXCLUDE: '1' } }
  const common = ['--reporter=dot', '--silent=passed-only']
  const started = Date.now()
  const codes = []
  if (parallel?.length !== 0) {
    console.log(`Running ${parallel?.length ?? 'all'} test files in ${processes} Vitest process(es) of ${workers} workers. Output follows as each one ends.`)
    codes.push(...await Promise.all(Array.from({ length: processes }, (_, i) => run([
      ...common, '--project=unit', '--project=tui', `--maxWorkers=${workers}`,
      ...(parallel ? parallel.filter((_, n) => n % processes === i) : [`--shard=${i + 1}/${processes}`]),
    ], options))))
  }
  if (timing?.length !== 0) codes.push(await run([...common, '--project=timing', ...(timing ?? [])], options))
  const failed = codes.some((code) => code !== 0)
  console.log(`${failed ? 'FAILED' : 'Passed'} in ${Math.round((Date.now() - started) / 1000)}s.`)
  return failed ? 1 : 0
}

async function runChanged() {
  let files = null
  try {
    files = await changedTests(branchPoint())
    if (files === null) console.log('A file that affects every test changed (package.json, the Vitest config or a setup file).')
  } catch (error) {
    console.log(`Could not read the import graph, so every test runs: ${error.message.split('\n')[0]}`)
  }
  if (files?.length === 0) {
    console.log('No test imports a changed file.')
    return 0
  }
  return runAll(files)
}

if (args[0] === '--since-main') process.exitCode = await runChanged()
else process.exitCode = args.length === 0 ? await runAll(null) : await run(args)
