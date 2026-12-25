// GET /studio/* answers without a sign-in, so a path that is not a plain name
// below the web root is refused before any file system call: resolving a UNC
// or device path would already reach another machine.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fsCalls = vi.hoisted(() => [] as string[])
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const spied = {
    realpath: (path: string) => { fsCalls.push(path); return actual.realpath(path) },
    readFile: (path: string) => { fsCalls.push(path); return actual.readFile(path) },
  }
  return { ...actual, ...spied, default: { ...actual, ...spied } }
})

import { isWebAssetPath } from '../src/main/daemon/web/assets'
import { DaemonRequestGuard } from '../src/main/daemon/request-guard'
import { registerWebStudio } from '../src/main/daemon/web/routes'

let root: string
let server: FastifyInstance
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'adf-web-paths-'))
  mkdirSync(join(root, 'assets'))
  writeFileSync(join(root, 'index.html'), '<html></html>')
  writeFileSync(join(root, 'assets', 'index-abcdefgh.js'), 'export {}')
  server = Fastify()
  registerWebStudio(server, new DaemonRequestGuard({ token: 'a'.repeat(43) }), { root })
  await server.listen({ host: '127.0.0.1', port: 0 })
  fsCalls.length = 0
})
afterEach(async () => { await server.close(); rmSync(root, { recursive: true, force: true }) })

/** The path as written: fetch and inject would normalize it. */
function get(path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: (server.server.address() as AddressInfo).port, path }, res => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)) })
    req.on('error', reject)
    req.end()
  })
}

describe('GET /studio/* paths', () => {
  it.each([
    '//192.0.2.1/share/x.js', '%2f%2f192.0.2.1%2fshare%2fx.js', '%2F192.0.2.1/share/x.js', '/etc/x.js', '///192.0.2.1/x.js',
    '%5c%5c192.0.2.1%5cshare%5cx.js', '//%3f/UNC/192.0.2.1/share/x.js', '//./pipe/x.js',
    'C:/x.js', 'C:x.js', 'c%3a/x.js', 'assets/index-abcdefgh.js::$DATA', '../x.js', 'assets/..%2f..%2fx.js', './index.html',
    'assets//index-abcdefgh.js', 'assets/', 'nul.js', 'assets/COM1.js', 'con', 'x%00.js', 'x%0a.js',
  ])('refuses %s without touching the file system', async (path) => {
    expect(await get(`/studio/${path}`)).toBe(404)
    expect(fsCalls).toEqual([])
  })

  it('still serves the shell and built assets', async () => {
    expect(await get('/studio/')).toBe(200)
    expect(await get('/studio/index.html')).toBe(200)
    expect(await get('/studio/assets/index-abcdefgh.js')).toBe(200)
    expect(await get('/studio/assets/missing.js')).toBe(404)
  })

  it('refuses control characters, backslashes and colons', () => {
    for (const path of ['a\u0000b', 'a\u001fb', 'a\u007fb', 'a\\b', 'C:b']) expect(isWebAssetPath(path), JSON.stringify(path)).toBe(false)
  })

  it('takes the names a build has', () => {
    for (const path of ['manifest.webmanifest', 'sw.js', 'icons/icon-192@2x.png', 'assets/console-abcdefgh.js', 'assets/nullable-abcdefgh.js', 'assets/com-abcdefgh.js', 'fonts/A B.woff2']) {
      expect(isWebAssetPath(path), path).toBe(true)
    }
  })
})
