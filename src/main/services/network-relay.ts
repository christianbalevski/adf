import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { pinnedFetch, readCapped } from '../utils/guarded-fetch'
import { containerExec } from './firecracker'

// This server runs INSIDE the offline guest. It has no authority. Treat every
// byte of its stdout as attacker-controlled, including after the handshake.
// A request is a URL, never a socket, a CONNECT tunnel or arbitrary headers.
const guest = String.raw`
const queue = []
const server = require('node:http').createServer((req, res) => {
  if (req.method !== 'GET' || req.url.length > 6000 || queue.length >= 4) {
    return res.writeHead(400).end()
  }
  queue.push(res)
  console.log(JSON.stringify(req.url.slice(1)))
})
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const response = queue.shift()
  const [status, body] = JSON.parse(line)
  response.writeHead(status).end(Buffer.from(body, 'base64'))
}).on('close', () => process.exit())
server.listen(17861, '127.0.0.1', () => console.log('ready'))
`

export async function startNetworkRelay(bin: string, name: string, domains: string[]) {
  const child = spawn(bin, containerExec(name, ['node', '-e', guest], { interactive: true }),
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  const controller = new AbortController()
  const close = () => {
    if (controller.signal.aborted) return
    controller.abort()
    child.stdin.destroy()
    child.kill()
  }
  child.on('error', close)
  child.stdin.on('error', close)
  child.once('exit', close)
  const get = pinnedFetch({ allowedDomains: domains })
  let markReady!: () => void
  let fail!: (error: Error) => void
  const ready = new Promise<void>((resolve, reject) => { markReady = resolve; fail = reject })
  const timer = setTimeout(close, 15000)
  controller.signal.addEventListener('abort', () => {
    clearTimeout(timer)
    fail(new Error('The approved-sites relay stopped. Restart the workspace.'))
  })
  async function serve() {
    let buffered = ''
    let started = false
    for await (const chunk of child.stdout.setEncoding('utf8')) {
      buffered += chunk
      while (buffered.includes('\n')) {
        const end = buffered.indexOf('\n')
        if (end > 8192) return
        const line = buffered.slice(0, end)
        buffered = buffered.slice(end + 1)
        if (!started) {
          if (line !== 'ready') return
          started = true
          clearTimeout(timer)
          markReady()
          continue
        }
        const url: unknown = JSON.parse(line)
        if (typeof url !== 'string') return
        let reply = '[403,""]'
        try {
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])
          const response = await get(url, { signal, redirect: 'error' })
          const body = await readCapped(response, 2 * 1024 * 1024)
          if (Buffer.isBuffer(body)) reply = JSON.stringify([response.status, body.toString('base64')])
        } catch { /* Refuse failed, oversized or disallowed requests alike. */ }
        if (!child.stdin.write(reply + '\n')) await once(child.stdin, 'drain', { signal: controller.signal })
      }
      if (buffered.length > 8192) return
    }
  }
  void serve().then(close, close)
  await ready
  return { close, signal: controller.signal }
}
