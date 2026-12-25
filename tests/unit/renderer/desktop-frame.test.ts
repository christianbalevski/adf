/**
 * The frame that shows a desktop in the desktop app: what its scheme serves,
 * which messages count, and when it is called stalled.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { desktopFrameHandler } from '../../../src/main/desktop-frame'
import { COPY_MS, openDesktopFrame, PING_MS } from '../../../src/renderer/utils/desktop-frame'
import { CLIPBOARD_LIMIT, fromDesktopFrame } from '../../../src/shared/desktop-frame'

describe('the scheme', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'adf-desktop-frame-'))
    for (const file of ['index.html', 'viewer.js', 'other.txt']) writeFileSync(join(dir, file), file)
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('serves the page and its script, nothing else', async () => {
    const get = desktopFrameHandler(dir, 'file:')
    expect(await (await get({ url: 'adf-desktop://d-1/' })).text()).toBe('index.html')
    expect(await (await get({ url: 'adf-desktop://d-1/viewer.js' })).text()).toBe('viewer.js')
    for (const path of ['other.txt', 'index.html', '..%2fother.txt', '%2e%2e/main/index.js', 'constructor']) {
      expect((await get({ url: `adf-desktop://d-1/${path}` })).status).toBe(404)
    }
  })

  it('lets the page connect to this computer only, and only Studio hold it', async () => {
    const csp = (await desktopFrameHandler(dir, 'file:')({ url: 'adf-desktop://d-1/' })).headers.get('content-security-policy')!.split('; ')
    expect(csp).toEqual(expect.arrayContaining(["default-src 'none'", 'connect-src ws://127.0.0.1:*', 'frame-ancestors file:']))
  })

  it('is the only frame a Studio window may show', () => {
    const main = readFileSync(resolve(__dirname, '../../../src/main/index.ts'), 'utf8')
    expect(main).toContain('`frame-src ${DESKTOP_FRAME_SCHEME}:`')
    expect(main).not.toContain('webviewTag')
  })
})

describe('messages from the frame', () => {
  it('takes the known ones, with only their own fields', () => {
    expect(fromDesktopFrame({ type: 'state', state: 'connected', more: 1 })).toEqual({ type: 'state', state: 'connected' })
    for (const other of [null, 'ready', {}, { type: 'open' }, { type: 'state', state: 'stalled' }, { type: 'copied', text: 1 }]) expect(fromDesktopFrame(other)).toBeNull()
  })

  it('cuts a text that is too long', () => {
    const message = fromDesktopFrame({ type: 'copied', text: 'x'.repeat(CLIPBOARD_LIMIT + 1), cut: false })
    expect(message).toEqual({ type: 'copied', text: 'x'.repeat(CLIPBOARD_LIMIT), cut: true })
  })
})

describe('its page', () => {
  it('logs why a desktop did not open, once, and answers no ping after that', async () => {
    const logged = vi.fn()
    const posted: unknown[] = []
    const parent = { postMessage: (message: unknown) => posted.push(message) }
    vi.resetModules()
    vi.stubGlobal('console', { warn: logged, error: logged })
    vi.stubGlobal('window', Object.assign(new EventTarget(), { parent }))
    vi.stubGlobal('location', { ancestorOrigins: ['file://'] })
    vi.stubGlobal('document', { getElementById: () => ({}) })
    vi.doMock('@novnc/novnc', () => ({ default: class { constructor() { throw new Error('no canvas') } } }))
    await import('../../../src/desktop-frame/viewer')
    const tell = (data: unknown) => window.dispatchEvent(Object.assign(new Event('message'), { data, source: parent, origin: 'null' }))
    tell({ type: 'ping' })
    tell({ type: 'open', port: 1, path: '/', matchTab: false })
    tell({ type: 'ping' })
    expect(posted).toEqual([{ type: 'ready' }, { type: 'pong' }])
    expect(logged.mock.calls).toEqual([['The desktop did not open: Error: no canvas']])
    vi.unstubAllGlobals()
    vi.doUnmock('@novnc/novnc')
    vi.resetModules()
  })

  it('logs nothing of what noVNC says', async () => {
    const logged = vi.fn()
    vi.stubGlobal('console', { warn: logged, error: logged })
    vi.stubGlobal('window', Object.assign(new EventTarget(), { parent: { postMessage() {} } }))
    vi.stubGlobal('location', { ancestorOrigins: ['file://'] })
    // Bound when it loads, as noVNC's own logging does.
    vi.doMock('@novnc/novnc', () => { const bound = [console.warn.bind(console), console.error.bind(console)]; return { default: () => bound.forEach((log) => log('x')) } })
    await import('../../../src/desktop-frame/viewer')
    const { default: log } = await import('@novnc/novnc') as unknown as { default: () => void }
    log()
    expect(logged).not.toHaveBeenCalled()
    const failure = new Event('error', { cancelable: true })
    window.dispatchEvent(failure)
    expect(failure.defaultPrevented).toBe(true)
    vi.unstubAllGlobals()
    vi.doUnmock('@novnc/novnc')
  })
})

describe('the frame', () => {
  const page = new EventTarget()
  const posted: { message: { type: string }; origin: string }[] = []
  const contentWindow = { postMessage: (message: { type: string }, origin: string) => posted.push({ message, origin }) }
  const states: string[] = []
  const frame = { contentWindow, src: '', style: {}, setAttribute() {}, focus() {}, remove: vi.fn() }
  const say = (data: unknown, from: { source?: unknown; origin?: string } = {}) =>
    page.dispatchEvent(Object.assign(new Event('message'), { data, source: contentWindow, origin: frame.src.slice(0, -1), ...from }))
  const start = () => openDesktopFrame({ append() {} } as never, { containerName: 'c', hostPort: 26580 }, false, (s) => states.push(s))

  beforeEach(() => {
    posted.length = states.length = 0
    frame.remove.mockClear()
    vi.useFakeTimers()
    vi.stubGlobal('window', page)
    vi.stubGlobal('document', { createElement: () => frame })
  })
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

  it('has a host of its own each time, and is told the stream when it is ready', () => {
    start().close()
    const first = frame.src
    const client = start()
    expect(first).toMatch(/^adf-desktop:\/\/d-[0-9a-f-]+\/$/)
    expect(frame.src).not.toBe(first)
    say({ type: 'ready' })
    expect(posted).toEqual([{ message: { type: 'open', port: 26580, path: '/websockify', matchTab: false }, origin: frame.src.slice(0, -1) }])
    client.close()
  })

  it('ignores another window or origin', () => {
    const client = start()
    say({ type: 'state', state: 'connected' }, { source: {} })
    say({ type: 'state', state: 'connected' }, { origin: 'adf-desktop://d-other' })
    expect(states).toEqual([])
    client.close()
  })

  it('hands over a copied text only when asked', async () => {
    const client = start()
    say({ type: 'copied', text: 'early', cut: false })
    const copied = client.copied()
    say({ type: 'copied', text: 'asked', cut: false })
    expect(await copied).toMatchObject({ text: 'asked', cut: false })
    client.close()
  })

  it('a late answer to Copy counts for nothing, also when the frame stalled meanwhile', async () => {
    const client = start()
    const late = client.copied()
    vi.advanceTimersByTime(COPY_MS)
    say({ type: 'copied', text: 'after the click', cut: false })
    expect(await late).toBeNull()
    vi.advanceTimersByTime(PING_MS - COPY_MS + PING_MS - 1)
    const asked = client.copied()
    vi.advanceTimersByTime(1)
    expect(states).toEqual(['stalled'])
    say({ type: 'copied', text: 'after the click', cut: false })
    expect(await asked).toBeNull()
    client.close()
  })

  it('is stalled when a ping stays unanswered, and back with the next answer', () => {
    const client = start()
    say({ type: 'state', state: 'connected' })
    vi.advanceTimersByTime(PING_MS)
    say({ type: 'pong' })
    vi.advanceTimersByTime(PING_MS)
    expect(states).toEqual(['connected'])
    vi.advanceTimersByTime(3 * PING_MS)
    expect(states).toEqual(['connected', 'stalled'])
    say({ type: 'pong' })
    expect(states).toEqual(['connected', 'stalled', 'connected'])
    client.close()
    vi.advanceTimersByTime(3 * PING_MS)
    expect(states).toHaveLength(3)
    expect(frame.remove).toHaveBeenCalledOnce()
  })
})
