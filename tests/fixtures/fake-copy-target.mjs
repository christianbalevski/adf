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

const script = args.includes('exec') && args.at(-2) === '-c' ? args.at(-1) : undefined
const step = args.includes('inspect') ? 'inspect' : script ? 'prepare' : 'copy'

if (fake.leftover && step === 'copy') {
  // A process that keeps only stderr open, as a daemon started by a login script does.
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => undefined, 60000)'], {
    stdio: ['ignore', 'ignore', 'inherit'], detached: true, windowsHide: true,
  })
  child.unref()
  appendFileSync(fake.log, JSON.stringify({ program: 'leftover', args: [], pid: child.pid }) + '\n')
}

if (program === 'which' || program.endsWith('\\where.exe')) console.log(args[0].replace('$PATH:', ''))
else if (fake.hangAt === step) setInterval(() => undefined, 1000)
else if (args.includes('inspect')) {
  if (fake.inspectError) fail(fake.inspectError, 125)
  else console.log(JSON.stringify([{ Id: fake.id, State: { Running: fake.running ?? true } }]))
} else if (script && !fake.shell) {
  if (fake.otherKind) fail(`adf-other-kind:./${fake.otherKind}\n`, 79)
  else if (fake.mkdirError) fail(fake.mkdirError, 1)
  else {
    for await (const chunk of process.stdin) void chunk
    process.stdout.write('adf-copied')
  }
  process.stdin.destroy()
} else if (fake.grandchild) {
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
  // Runs the real thing here: the login shell of ssh, `exec` and `cp` of a container.
  const path = (args.at(-1) === '-' ? args.at(-2) : args.at(-1)).replace(/^[0-9a-f]{64}:/, '')
  const [command, ...rest] = program === 'ssh' ? [args.at(-1)]
    : script ? ['cd "$1" && exec "$2" -c "$3"', args[args.indexOf('-w') + 1], fake.shell, script]
      : args.includes('-cf') ? ['exec tar -cf - -C "$1" "$2"', args.at(-2), args.at(-1)]
      : args.at(-1) === '-' ? ['exec tar -cf - -C "${1%/*}" "./${1##*/}"', path]
        : ['exec tar -xf - -C "$1"', path]
  // Emulate a Linux container without macOS tar adding AppleDouble metadata.
  // SSH must still exercise the command's own COPYFILE_DISABLE setting.
  if (process.platform === 'darwin' && program !== 'ssh') process.env.COPYFILE_DISABLE = '1'
  const child = spawn(fake.shell, ['-c', command, 'sh', ...rest], { stdio: 'inherit', windowsHide: true })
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
