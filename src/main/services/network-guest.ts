// Runs inside the offline guest. DNS is synthetic and never leaves the guest.
// This helper only gets clients to the relay. The runtime enforces the policy
// independently, even if guest code replaces this entire program.
export const networkGuest = String.raw`
const fs = require('node:fs')
const net = require('node:net')
const dns = require('node:dgram').createSocket('udp4')
const http2 = require('node:http2')
const { Duplex } = require('node:stream')
let hosts
const loopback = '127.0.0.2'

// Clean up the old terminating gateway's guest-only trust entries on upgrade.
const cert = '/usr/local/share/ca-certificates/adf-sites.crt'
if (fs.existsSync(cert)) {
  const { execFileSync } = require('node:child_process')
  const run = (bin, ...args) => execFileSync(bin, args, { stdio: 'ignore', windowsHide: true })
  for (const path of ['/root/.pki/nssdb', '/root/.local/share/pki/nssdb']) {
    if (fs.existsSync(path + '/cert9.db')) {
      try { run('certutil', '-D', '-d', 'sql:' + path, '-n', 'ADF workspace') } catch {}
    }
  }
  fs.unlinkSync(cert)
  run('update-ca-certificates', '--fresh')
  const lines = fs.readFileSync('/etc/hosts', 'utf8').split('\n')
  fs.writeFileSync('/etc/hosts', lines.filter(l => !l.endsWith('# adf-sites')).join('\n'))
}

// One ordinary IN question. Approved A records point to the local TLS port,
// other types return no data, and unlisted names return NXDOMAIN. No recursion,
// search suffixes, upstream DNS or external interfaces are needed.
dns.on('message', (q, client) => {
  if (q.length < 17 || q[2] & 0xf8 || q.readUInt16BE(4) !== 1) return
  let i = 12
  const labels = []
  while (q[i]) {
    const n = q[i++]
    if (n > 63 || i + n > 266 || i + n >= q.length) return
    const label = q.toString('latin1', i, i + n)
    if (!/^[a-z0-9-]+$/i.test(label)) return
    labels.push(label.toLowerCase())
    i += n
  }
  if (i + 5 > q.length || q.readUInt16BE(i + 3) !== 1) return
  const name = labels.join('.')
  const allowed = hosts.some(h => h.startsWith('*.') ? name.endsWith(h.slice(1)) : h === name)
  const answer = allowed && q.readUInt16BE(i + 1) === 1
  const reply = q.subarray(0, i + 5)
  reply.writeUInt16BE(allowed ? 0x8180 : 0x8183, 2)
  reply.writeUInt16BE(answer ? 1 : 0, 6)
  reply.fill(0, 8, 12)
  const record = Buffer.from([192,12, 0,1, 0,1, 0,0,0,60, 0,4, 127,0,0,2])
  dns.send(answer ? [reply, record] : reply, client.port, client.address)
})

const channel = Duplex.from({ readable: process.stdin, writable: process.stdout })
const session = http2.connect('http://localhost', { createConnection: () => channel })
session.on('close', () => process.exit())
process.stdin.on('end', () => process.exit())
const server = net.createServer(socket => {
  const stream = session.request({ ':method': 'POST', ':path': '/' }, { endStream: false })
  stream.on('error', () => socket.destroy())
  stream.on('close', () => { if (!stream.readableEnded) socket.destroy() })
  socket.on('error', () => stream.destroy())
  socket.on('close', () => stream.destroy())
  socket.pipe(stream).pipe(socket)
})
server.maxConnections = 32
const list = session.request({ ':path': '/names' })
let data = ''
list.setEncoding('utf8')
list.on('data', chunk => { data += chunk })
list.on('end', () => {
  hosts = JSON.parse(data)
  dns.bind(53, loopback, () => server.listen(443, loopback, () => {
    fs.writeFileSync('/etc/resolv.conf', 'nameserver ' + loopback + '\n')
    process.title = 'adf-https'
    const identity = Buffer.alloc(8)
    identity.writeUInt32BE(process.pid)
    session.ping(identity, () => {})
  }))
})
`
