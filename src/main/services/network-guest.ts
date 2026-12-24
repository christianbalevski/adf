// Executed by Node *inside* the offline guest. Even a replaced guest program
// can only send untrusted HTTP requests to the runtime over its stdio channel.
export const networkGuest = String.raw`
const fs = require('node:fs')
const https = require('node:https')
const http2 = require('node:http2')
const { Duplex } = require('node:stream')
const { execFileSync } = require('node:child_process')
const hosts = JSON.parse(process.argv[1])
const run = (bin, ...args) => execFileSync(bin, args, { stdio: 'ignore', windowsHide: true })

// One leaf certificate limited to the exact approved names. No issuer key,
// trust settings or private keys are copied between the guest and its owner.
const dir = fs.mkdtempSync('/tmp/adf-sites-')
const cert = '/usr/local/share/ca-certificates/adf-sites.crt'
const key = dir + '/key'
fs.mkdirSync('/usr/local/share/ca-certificates', { recursive: true })
run('openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
  '-nodes', '-keyout', key, '-out', cert, '-days', '365', '-subj', '/CN=ADF workspace',
  '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'extendedKeyUsage=serverAuth',
  '-addext', 'subjectAltName=' + hosts.map(h => 'DNS:' + h).join(','))
const tls = { key: fs.readFileSync(key), cert: fs.readFileSync(cert) }
fs.rmSync(dir, { recursive: true })
run('update-ca-certificates')
const nss = fs.existsSync('/root/.pki/nssdb') ? '/root/.pki/nssdb' : '/root/.local/share/pki/nssdb'
fs.mkdirSync(nss, { recursive: true })
if (!fs.existsSync(nss + '/cert9.db')) run('certutil', '-N', '--empty-password', '-d', 'sql:' + nss)
const db = ['-d', 'sql:' + nss, '-n', 'ADF workspace']
try { run('certutil', '-D', ...db) } catch {}
run('certutil', '-A', ...db, '-t', 'P,,', '-i', cert)

const base = fs.readFileSync('/etc/hosts', 'utf8').split('\n').filter(l => !l.endsWith('# adf-sites')).join('\n').trimEnd()
fs.writeFileSync('/etc/hosts', base + '\n' + hosts.map(h => '127.0.0.2 ' + h + ' # adf-sites\n').join(''))

const channel = Duplex.from({ readable: process.stdin, writable: process.stdout })
const session = http2.connect('http://localhost', { createConnection: () => channel })
session.on('close', () => process.exit())
process.stdin.on('end', () => process.exit())
const skip = new Set(['host','connection','proxy-connection','upgrade','transfer-encoding','keep-alive','te','trailer'])
const server = https.createServer(tls, (req, res) => {
  const host = (req.headers.host || '').toLowerCase().replace(/:443$/, '')
  if (!hosts.includes(host) || host !== req.socket.servername) return res.writeHead(403).end()
  const headers = { ':authority': host, ':path': req.url, ':scheme': 'https', ':method': req.method }
  for (const [k,v] of Object.entries(req.headers)) if (!skip.has(k)) headers[k] = v
  const stream = session.request(headers, { endStream: false })
  stream.on('response', h => {
    const status = h[':status']
    delete h[':status']
    res.writeHead(status, h)
    stream.pipe(res)
  })
  stream.on('error', () => res.destroy())
  res.on('close', () => stream.close())
  req.pipe(stream)
})
server.listen(443, '127.0.0.2', () => {
  process.title = 'adf-https'
  const identity = Buffer.alloc(8)
  identity.writeUInt32BE(process.pid)
  session.ping(identity, () => {})
})
`
