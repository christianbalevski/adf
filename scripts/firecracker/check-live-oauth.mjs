// Disposable guest only. Keep the code and short-lived access token in memory.
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'

const issuer = 'https://demo.duendesoftware.com'
const client_id = 'interactive.public.short'
const state = randomBytes(32).toString('base64url')
const verifier = randomBytes(48).toString('base64url')
const server = createServer()
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const redirect_uri = 'http://127.0.0.1:' + server.address().port + '/callback'
const code = new Promise(resolve => {
  server.on('request', (req, res) => {
    const url = new URL(req.url, redirect_uri)
    if (req.method !== 'GET' || url.pathname !== '/callback' || url.searchParams.get('state') !== state || !url.searchParams.get('code')) {
      res.writeHead(400).end()
      return
    }
    res.writeHead(200, { 'Cache-Control': 'no-store', Connection: 'close' }).end('Callback received')
    resolve(url.searchParams.get('code'))
    server.close()
  })
})
const params = new URLSearchParams({
  client_id, redirect_uri, state, response_type: 'code', scope: 'openid profile',
  code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
})
console.log(issuer + '/connect/authorize?' + params)
const authorizationCode = await code
const token = await fetch(issuer + '/connect/token', {
  method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
  body: new URLSearchParams({ client_id, redirect_uri, code: authorizationCode, code_verifier: verifier, grant_type: 'authorization_code' }),
})
if (!token.ok) throw new Error('Token exchange failed ' + token.status)
const { access_token } = await token.json()
if (!access_token) throw new Error('Missing access token')
const profile = await fetch(issuer + '/connect/userinfo', {
  headers: { Authorization: 'Bearer ' + access_token }, redirect: 'error', signal: AbortSignal.timeout(30000),
})
if (!profile.ok || !(await profile.json()).sub) throw new Error('UserInfo failed ' + profile.status)
