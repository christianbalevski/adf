/**
 * Serves the Computer tab's display page (shared/desktop-frame.ts) on its own
 * scheme: these two built files, at any host, and nothing else. Read through
 * fs, which also reads them inside a packaged app's asar.
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const FILES: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/viewer.js': { file: 'viewer.js', type: 'text/javascript; charset=utf-8' },
}

/** `studio`: the CSP source of the page that may hold the frame. */
export function desktopFrameHandler(dir: string, studio: string): (request: { url: string }) => Promise<Response> {
  const csp = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'unsafe-inline'",
    'img-src data: blob:',
    'connect-src ws://127.0.0.1:*',
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${studio}`,
  ].join('; ')
  return async (request) => {
    const entry = FILES[new URL(request.url).pathname]
    if (!entry) return new Response(null, { status: 404 })
    return new Response(await readFile(join(dir, entry.file)), {
      headers: { 'Content-Type': entry.type, 'Content-Security-Policy': csp, 'X-Content-Type-Options': 'nosniff' },
    })
  }
}
