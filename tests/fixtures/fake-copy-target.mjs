// Stands in for ssh, docker and podman: `node fake-copy-target.mjs <program> <args…>`.
// FAKE_COPY holds the behaviour as JSON; every call is appended to its `log` file.
import { spawn } from 'node:child_process'
import { appendFileSync, createReadStream, createWriteStream } from 'node:fs'
import console from 'node:console'
import process from 'node:process'
import { pipeline } from 'node:stream/promises'
import { setInterval, setTimeout } from 'node:timers'

const fake = JSON.parse(process.env.FAKE_COPY)
const [program, ...args] = process.argv.slice(2)
appendFileSync(fake.log, JSON.stringify({ program, args, pid: process.pid }) + '\n')

const fail = (stderr, code) => {
  process.exitCode = code
  process.stderr.write(stderr)
}

if (program === 'which' || program === 'where') console.log(args[0])
else if (args.includes('inspect')) {
  if (fake.inspectError) fail(fake.inspectError, 125)
  else console.log(JSON.stringify([{ Id: fake.id, State: { Running: fake.running ?? true } }]))
} else if (args.includes('mkdir')) {
  if (fake.mkdirError) fail(fake.mkdirError, 1)
} else if (args.includes('test')) process.exitCode = fake.otherKind ? 0 : 1
else if (fake.grandchild) {
  // Holds the pipes of this process, and outlives it unless the whole tree is killed.
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => undefined, 60000)'], {
    stdio: 'inherit', detached: fake.grandchild === 'orphan', windowsHide: true,
  })
  appendFileSync(fake.log, JSON.stringify({ program: 'grandchild', args: [], pid: child.pid }) + '\n')
  if (fake.grandchild === 'orphan') process.exit(0)
} else if (fake.hang) {
  if (fake.send) createReadStream(fake.send).pipe(process.stdout)
  setInterval(() => undefined, 1000)
}
else if (fake.noDash && args.includes('cp')) fail(`Error: "/dev/std${args.at(-1) === '-' ? 'out' : 'in'}" could not be found on the host: no such file or directory\n`, 125)
else if (fake.shell) {
  const child = spawn('sh', ['-c', args.at(-1)], { stdio: 'inherit', windowsHide: true })
  child.on('exit', (code) => { process.exitCode = code ?? 1 })
} else {
  if (fake.send) await pipeline(createReadStream(fake.send), process.stdout)
  if (fake.receive) {
    if (fake.slow) await new Promise((resolve) => { setTimeout(resolve, 500) })
    await pipeline(process.stdin, createWriteStream(fake.receive))
    if (program === 'ssh') process.stdout.write('some login message\nadf-copied')
  }
  if (fake.stderr) fail(fake.stderr.repeat(fake.repeat ?? 1), fake.code ?? 0)
  // Without this, unread input would keep the process alive.
  process.stdin.destroy()
}
