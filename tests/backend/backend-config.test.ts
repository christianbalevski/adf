import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  BACKEND_CONFIG_FILE,
  applyBackendPatch,
  backendConfigPath,
  createBackendSettingsStore,
  defaultBackendConfig,
  normalizeBackendConfig,
  persistBackendConfig,
  readRemoteToken,
  resolveBootBackend,
  type SecretCodec,
  type StudioBackendConfig,
} from '../../src/main/backend/backend-config'
import { checkRemoteDaemonUrl } from '../../src/shared/utils/remote-backend-url'

const TOKEN = 'tok_3f9b2c7e1a5d4f60b8e2c9a7d1f3e5b7'

/** Stand-in for safeStorage: reversible, and never contains the plain token. */
function fakeCodec(available = true): SecretCodec {
  return {
    available: () => available,
    encrypt: (plain) => {
      if (!available) throw new Error('unavailable')
      return 'safe:' + Buffer.from([...plain].reverse().join('')).toString('base64')
    },
    decrypt: (stored) => [...Buffer.from(stored.slice(5), 'base64').toString()].reverse().join(''),
  }
}

function recordingLog() {
  const lines: string[] = []
  return {
    lines,
    log: {
      log: (...args: unknown[]) => { lines.push(args.map(String).join(' ')) },
      warn: (...args: unknown[]) => { lines.push(args.map(String).join(' ')) },
    },
  }
}

function tempConfigPath(): string {
  return backendConfigPath(mkdtempSync(join(tmpdir(), 'adf-backend-config-')))
}

/** A studio-backend.json as Studio 0.8.x left it with `mode`. */
function savedConfigPath(mode: 'local' | 'embedded' = 'local'): string {
  const path = tempConfigPath()
  writeFileSync(path, JSON.stringify({ v: 1, mode }))
  return path
}

describe('resolveBootBackend', () => {
  it('resolves the defaults, logs nothing and writes nothing when there is no file', () => {
    const path = tempConfigPath()
    const { lines, log } = recordingLog()
    const boot = resolveBootBackend(path, {}, log)
    expect(boot).toEqual({ source: 'default', wasEmbedded: false, handoverPending: false, configPath: path, config: defaultBackendConfig(), writeBlocked: null, notices: [], dropped: [], fileProblem: null })
    expect(lines).toEqual([])
    expect(existsSync(path)).toBe(false)
  })

  it('names the file studio-backend.json in the given directory', () => {
    expect(backendConfigPath(join('x', 'userData'))).toBe(join('x', 'userData', BACKEND_CONFIG_FILE))
    expect(BACKEND_CONFIG_FILE).toBe('studio-backend.json')
  })

  it('reads the file', () => {
    const path = tempConfigPath()
    writeFileSync(path, JSON.stringify({ v: 1, mode: 'local', keepDaemonRunning: true }))
    expect(resolveBootBackend(path, {}, recordingLog().log)).toMatchObject({ source: 'file', wasEmbedded: false, config: { mode: 'local', keepDaemonRunning: true } })
  })

  it.each(['embedded', ' EMBEDDED ', 'local', 'remote', 'daemon'])('ADF_STUDIO_BACKEND=%s changes nothing, and is logged', (value) => {
    const path = savedConfigPath()
    const { lines, log } = recordingLog()
    expect(resolveBootBackend(path, { ADF_STUDIO_BACKEND: value }, log)).toEqual(resolveBootBackend(path, {}, recordingLog().log))
    expect(lines).toEqual([expect.stringContaining('Ignoring ADF_STUDIO_BACKEND')])
  })

  it('falls back to the default and keeps a copy of a corrupt file', () => {
    const path = tempConfigPath()
    writeFileSync(path, '{ not json')
    const { lines, log } = recordingLog()
    expect(resolveBootBackend(path, {}, log)).toMatchObject({ source: 'file', config: defaultBackendConfig() })
    expect(readdirSync(join(path, '..')).some((n) => n.startsWith(`${BACKEND_CONFIG_FILE}.corrupt-`))).toBe(true)
    expect(lines.some((l) => l.includes('could not be parsed') && l.includes('using the defaults'))).toBe(true)
  })

  it('falls back to the default on an unknown mode', () => {
    const path = tempConfigPath()
    writeFileSync(path, JSON.stringify({ mode: 'hybrid' }))
    const { lines, log } = recordingLog()
    expect(resolveBootBackend(path, {}, log).config.mode).toBe('local')
    expect(lines.some((l) => l.includes('unknown mode') && l.includes('using local'))).toBe(true)
  })

  it('a file that says embedded (Studio 0.8.x) is read as local, marked, with the rest kept', () => {
    const path = tempConfigPath()
    writeFileSync(path, JSON.stringify({ v: 1, mode: 'embedded', keepDaemonRunning: true }))
    const { lines, log } = recordingLog()
    expect(resolveBootBackend(path, {}, log)).toMatchObject({ source: 'file', wasEmbedded: true, config: { mode: 'local', keepDaemonRunning: true }, fileProblem: null })
    expect(lines.join('\n')).toContain('says embedded (an older Studio)')
  })

  it('names the file problem (W5-I review): corrupt, not an object, unknown mode, unreadable', () => {
    const at = (content: string) => { const path = tempConfigPath(); writeFileSync(path, content); return resolveBootBackend(path, {}, recordingLog().log).fileProblem }
    expect(at('{ not json')).toMatch(/could not be parsed and was moved to/)
    expect(at('[1]')).toBe('the file is not a JSON object')
    expect(at(JSON.stringify({ mode: 'hybrid' }))).toBe('the file names the unknown mode "hybrid"')
    expect(at(JSON.stringify({ v: 1, mode: 'local', remote: { url: 'ftp://x' } }))).toBeNull()
    const dir = tempConfigPath()
    mkdirSync(dir)
    expect(resolveBootBackend(dir, {}, recordingLog().log)).toMatchObject({ fileProblem: expect.stringMatching(/could not be read/), writeBlocked: expect.stringMatching(/Fix its permissions or delete it/) })
  })
})

describe('persistBackendConfig', () => {
  it('writes what the first launch resolved, so the next one reads a file', async () => {
    const path = tempConfigPath()
    const { lines, log } = recordingLog()
    expect(await persistBackendConfig(resolveBootBackend(path, {}, log), 'first launch', log)).toBe(true)
    expect(JSON.parse(readFileSync(path, 'utf-8'))).toEqual({ v: 1, mode: 'local', keepDaemonRunning: false, remote: { url: null, token: null, allowInsecureHttp: false } })
    expect(lines.join('\n')).toContain('(first launch)')
    expect(resolveBootBackend(path, {}, recordingLog().log)).toMatchObject({ source: 'file', notices: [] })
  })

  it('rewrites a file that said embedded as local', async () => {
    const path = savedConfigPath('embedded')
    expect(await persistBackendConfig(resolveBootBackend(path, {}, recordingLog().log), 'was embedded', recordingLog().log)).toBe(true)
    expect(JSON.parse(readFileSync(path, 'utf-8')).mode).toBe('local')
    expect(resolveBootBackend(path, {}, recordingLog().log).wasEmbedded).toBe(false)
  })

  it('does not overwrite a file it could not read', async () => {
    const path = tempConfigPath()
    mkdirSync(path)
    const boot = resolveBootBackend(path, {}, recordingLog().log)
    expect(boot.writeBlocked).toBeTruthy()
    expect(await persistBackendConfig(boot, 'test', recordingLog().log)).toBe(false)
  })

  it('says so when the write fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-backend-config-'))
    const blocker = join(dir, 'not-a-dir')
    writeFileSync(blocker, '')
    const { lines, log } = recordingLog()
    const boot = resolveBootBackend(backendConfigPath(blocker), {}, log)
    expect(await persistBackendConfig(boot, 'first launch', log)).toBe(false)
    expect(lines.join('\n')).toContain('Could not write')
  })
})

describe('normalizeBackendConfig', () => {
  it('drops a token that is not stored as safe:, without logging its value', () => {
    const { config, warnings } = normalizeBackendConfig({ mode: 'remote', remote: { url: 'https://adf.example.com', token: TOKEN } })
    expect(config.remote.token).toBeNull()
    expect(warnings.join('\n')).not.toContain(TOKEN)
  })

  it('defaults keepDaemonRunning to false', () => {
    expect(normalizeBackendConfig({ mode: 'local' }).config.keepDaemonRunning).toBe(false)
  })
})

describe('Settings → Connections store', () => {
  function store(opts: { codec?: SecretCodec; path?: string } = {}) {
    const path = opts.path ?? savedConfigPath()
    const rec = recordingLog()
    const boot = resolveBootBackend(path, {}, rec.log)
    const s = createBackendSettingsStore({ boot, codec: opts.codec ?? fakeCodec(), log: rec.log })
    return { path, s, lines: rec.lines }
  }

  it('persists keepDaemonRunning', async () => {
    const { path, s } = store()
    expect(s.get().configured.keepDaemonRunning).toBe(false)
    await s.set({ keepDaemonRunning: true })
    expect(JSON.parse(readFileSync(path, 'utf-8')).keepDaemonRunning).toBe(true)
    expect(resolveBootBackend(path, {}, recordingLog().log).config.keepDaemonRunning).toBe(true)
  })

  it('stores the token as safe: and never returns or logs it', async () => {
    const { path, s, lines } = store()
    const result = await s.set({ remoteUrl: 'https://adf.example.com/', remoteToken: TOKEN })
    expect(result.ok).toBe(true)
    const onDisk = readFileSync(path, 'utf-8')
    expect(onDisk).not.toContain(TOKEN)
    expect(JSON.parse(onDisk).remote.token).toMatch(/^safe:/)
    expect(JSON.stringify(result)).not.toContain(TOKEN)
    expect(JSON.stringify(s.get())).not.toContain(TOKEN)
    expect(JSON.stringify(s.get())).not.toContain(JSON.parse(onDisk).remote.token)
    expect(s.get().configured).toMatchObject({ remoteUrl: 'https://adf.example.com', remoteTokenSaved: true })
    expect(lines.join('\n')).not.toContain(TOKEN)
    expect(lines.join('\n')).toContain('remote token saved')
    expect(readRemoteToken(s.config(), fakeCodec())).toBe(TOKEN)
  })

  it('removes the token when the URL moves to another origin', async () => {
    const { s } = store()
    await s.set({ remoteUrl: 'https://adf.example.com', remoteToken: TOKEN })
    const samePath = await s.set({ remoteUrl: 'https://adf.example.com/adf' })
    expect(samePath.ok && samePath.view.configured.remoteTokenSaved).toBe(true)
    const moved = await s.set({ remoteUrl: 'https://other.example.com' })
    expect(moved.ok).toBe(true)
    if (!moved.ok) return
    expect(moved.view.configured.remoteTokenSaved).toBe(false)
    expect(moved.notices.join(' ')).toContain('token was removed')
  })

  it('refuses a token when encryption is unavailable', async () => {
    const { path, s } = store({ codec: fakeCodec(false) })
    const result = await s.set({ remoteUrl: 'https://adf.example.com', remoteToken: TOKEN })
    expect(result).toMatchObject({ ok: false, code: 'encryption_unavailable' })
    expect(readFileSync(path, 'utf-8')).toBe(JSON.stringify({ v: 1, mode: 'local' }))
  })

  it('refuses a token without a URL and a token with spaces', async () => {
    const { s } = store()
    expect(await s.set({ remoteToken: TOKEN })).toMatchObject({ ok: false, code: 'token_without_url' })
    expect(await s.set({ remoteUrl: 'https://adf.example.com', remoteToken: 'a b' })).toMatchObject({ ok: false, code: 'invalid_token' })
  })

  it('clears URL and token together', async () => {
    const { s } = store()
    await s.set({ remoteUrl: 'https://adf.example.com', remoteToken: TOKEN })
    const result = await s.set({ remoteUrl: null })
    expect(result.ok && result.view.configured).toMatchObject({ remoteUrl: null, remoteTokenSaved: false })
  })
})

describe('remote URL rules (§9.2)', () => {
  const codec = fakeCodec()
  const apply = (remoteUrl: string, allowInsecureHttp?: boolean) =>
    applyBackendPatch(
      defaultBackendConfig(),
      { remoteUrl, allowInsecureHttp, insecureHttpOrigin: allowInsecureHttp ? new URL(remoteUrl).origin : undefined },
      { codec },
    )

  it('accepts https, loopback and tailnet http', () => {
    expect(checkRemoteDaemonUrl('https://adf.example.com').kind).toBe('https')
    expect(checkRemoteDaemonUrl('http://127.0.0.1:7385').kind).toBe('loopback')
    expect(checkRemoteDaemonUrl('http://localhost:7385').kind).toBe('loopback')
    expect(checkRemoteDaemonUrl('http://[::1]:7385').kind).toBe('loopback')
    expect(checkRemoteDaemonUrl('http://100.101.102.103:7385').kind).toBe('tailnet')
    expect(checkRemoteDaemonUrl('http://[fd7a:115c:a1e0::1]:7385').kind).toBe('tailnet')
    expect(checkRemoteDaemonUrl('http://100.128.0.1').kind).toBe('insecure-http')
    expect(apply('http://100.64.0.1:7385').ok).toBe(true)
  })

  it('requires confirmation for other plain-http URLs', () => {
    expect(apply('http://192.168.1.20:7385')).toMatchObject({ ok: false, code: 'insecure_url_unconfirmed' })
    const confirmed = apply('http://192.168.1.20:7385', true)
    expect(confirmed.ok && confirmed.config.remote).toMatchObject({ url: 'http://192.168.1.20:7385', allowInsecureHttp: true })
  })

  it('rejects credentials, queries and other schemes', () => {
    expect(apply('https://user:pw@adf.example.com')).toMatchObject({ ok: false, code: 'invalid_url' })
    expect(apply('https://adf.example.com/?token=x')).toMatchObject({ ok: false, code: 'invalid_url' })
    expect(apply('ftp://adf.example.com')).toMatchObject({ ok: false, code: 'invalid_url' })
  })
})

describe('review fixes', () => {
  const codec = fakeCodec()
  const opts = { codec }
  const confirmed = (url: string): StudioBackendConfig => ({ ...defaultBackendConfig(), remote: { url, token: null, allowInsecureHttp: true } })

  it('does not carry a plain-http confirmation over to a new origin', () => {
    const current = confirmed('http://192.168.1.5:7385')
    // The renderer used to send the stale `true` with the new URL.
    expect(applyBackendPatch(current, { remoteUrl: 'http://203.0.113.9:7385', allowInsecureHttp: true }, opts))
      .toMatchObject({ ok: false, code: 'insecure_url_unconfirmed' })
    expect(applyBackendPatch(current, { remoteUrl: 'http://203.0.113.9:7385', allowInsecureHttp: true, insecureHttpOrigin: 'http://192.168.1.5:7385' }, opts))
      .toMatchObject({ ok: false, code: 'insecure_url_unconfirmed' })
    const fresh = applyBackendPatch(current, { remoteUrl: 'http://203.0.113.9:7385', allowInsecureHttp: true, insecureHttpOrigin: 'http://203.0.113.9:7385' }, opts)
    expect(fresh.ok && fresh.config.remote).toMatchObject({ url: 'http://203.0.113.9:7385', allowInsecureHttp: true })
    // Same origin, new path: the earlier confirmation still holds.
    const samePath = applyBackendPatch(current, { remoteUrl: 'http://192.168.1.5:7385/adf', allowInsecureHttp: true }, opts)
    expect(samePath.ok && samePath.config.remote.allowInsecureHttp).toBe(true)
  })

  it('never hands out the token for an unconfirmed plain-http URL from the file; an older remote-mode file runs This computer (multi-runtime.md §7.3)', () => {
    const path = tempConfigPath()
    writeFileSync(path, JSON.stringify({ v: 1, mode: 'remote', remote: { url: 'http://192.168.1.5:7385', token: 'safe:abc' } }))
    const { lines, log } = recordingLog()
    const boot = resolveBootBackend(path, {}, log)
    expect(boot.config.mode).toBe('remote')
    // Kept (Settings shows it, a save keeps it), never used.
    expect(boot.config.remote).toEqual({ url: 'http://192.168.1.5:7385', token: 'safe:abc', allowInsecureHttp: false })
    expect(readRemoteToken(boot.config, fakeCodec())).toBeNull()
    expect(lines.some((l) => l.includes('not used until confirmed'))).toBe(true)
    expect(lines.some((l) => l.includes('says remote (an older Studio)'))).toBe(true)
    // W0-E follow-up: the refusal is visible in Settings → Connections; the slot's runtime fails with it.
    const view = createBackendSettingsStore({ boot, codec: fakeCodec(), log: recordingLog().log }).get()
    expect(view.remoteUrlProblem).toMatch(/not confirmed/)
    expect(view.configured).toMatchObject({ remoteUrl: 'http://192.168.1.5:7385', remoteTokenSaved: true, allowInsecureHttp: false })
  })

  it('an unrelated save keeps the unconfirmed URL and the mode in the file', async () => {
    const path = tempConfigPath()
    writeFileSync(path, JSON.stringify({ v: 1, mode: 'remote', remote: { url: 'http://192.168.1.5:7385', token: 'safe:abc' } }))
    const boot = resolveBootBackend(path, {}, recordingLog().log)
    const s = createBackendSettingsStore({ boot, codec: fakeCodec(), log: recordingLog().log })
    expect((await s.set({ keepDaemonRunning: true })).ok).toBe(true)
    expect(JSON.parse(readFileSync(path, 'utf-8'))).toMatchObject({ mode: 'remote', keepDaemonRunning: true, remote: { url: 'http://192.168.1.5:7385', token: 'safe:abc', allowInsecureHttp: false } })
  })

  it('the save that leaves out fields the boot read ignored says so, once', async () => {
    const path = tempConfigPath()
    writeFileSync(path, JSON.stringify({ v: 1, mode: 'local', remote: { url: 'ftp://adf.example.com' } }))
    const boot = resolveBootBackend(path, {}, recordingLog().log)
    const s = createBackendSettingsStore({ boot, codec: fakeCodec(), log: recordingLog().log })
    expect(s.get().active.notices.join(' ')).toMatch(/ignored the remote daemon URL/)
    const first = await s.set({ keepDaemonRunning: true })
    expect(first.ok && first.notices.join(' ')).toMatch(/no longer holds the remote daemon URL/)
    const second = await s.set({ keepDaemonRunning: false })
    expect(second.ok && second.notices).toEqual([])
  })

  it('a confirmed plain-http URL can be un-confirmed without changing it (W0-E follow-up)', () => {
    const current: StudioBackendConfig = { ...defaultBackendConfig(), mode: 'remote', remote: { url: 'http://192.168.1.5:7385', token: 'safe:abc', allowInsecureHttp: true } }
    const result = applyBackendPatch(current, { remoteUrl: 'http://192.168.1.5:7385', allowInsecureHttp: false }, opts)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.config.remote).toEqual({ url: 'http://192.168.1.5:7385', token: 'safe:abc', allowInsecureHttp: false })
    expect(result.notices.join(' ')).toMatch(/will not send the token/)
    expect(readRemoteToken(result.config, fakeCodec())).toBeNull()
    // Re-confirming takes the origin again.
    const again = applyBackendPatch(result.config, { allowInsecureHttp: true, insecureHttpOrigin: 'http://192.168.1.5:7385' }, opts)
    expect(again.ok && again.config.remote.allowInsecureHttp).toBe(true)
  })

  it('does not block unrelated saves on a stored unconfirmed URL', () => {
    const current: StudioBackendConfig = { ...defaultBackendConfig(), mode: 'local', remote: { url: 'http://192.168.1.5:7385', token: null, allowInsecureHttp: false } }
    expect(applyBackendPatch(current, { keepDaemonRunning: true }, opts).ok).toBe(true)
    expect(applyBackendPatch(current, { remoteUrl: 'http://192.168.1.5:7385' }, opts)).toMatchObject({ ok: false, code: 'insecure_url_unconfirmed' })
  })

  it('warns and refuses saves when the file cannot be read', async () => {
    const path = tempConfigPath()
    mkdirSync(path) // a directory where the file should be: readFileSync fails with EISDIR
    const { lines, log } = recordingLog()
    const boot = resolveBootBackend(path, {}, log)
    expect(boot).toMatchObject({ source: 'file' })
    expect(boot.writeBlocked).toContain('could not be read')
    expect(lines.some((l) => l.includes('could not be read'))).toBe(true)
    const s = createBackendSettingsStore({ boot, codec, log })
    expect(await s.set({ keepDaemonRunning: true })).toMatchObject({ ok: false, code: 'file_unreadable' })
  })

  it('parses a file with a UTF-8 BOM', () => {
    const path = tempConfigPath()
    writeFileSync(path, '﻿' + JSON.stringify({ mode: 'local' }))
    expect(resolveBootBackend(path, {}, recordingLog().log)).toMatchObject({ source: 'file', fileProblem: null })
  })

  it('rejects wrongly typed patch fields instead of throwing', () => {
    const current = defaultBackendConfig()
    expect(applyBackendPatch(current, { remoteUrl: 5 } as never, opts)).toMatchObject({ ok: false, code: 'invalid_url' })
    expect(applyBackendPatch(current, { remoteToken: 5 } as never, opts)).toMatchObject({ ok: false, code: 'invalid_token' })
    expect(applyBackendPatch(current, { keepDaemonRunning: 'yes' } as never, opts)).toMatchObject({ ok: false, code: 'invalid_patch' })
  })

  it('reports why encryption is unavailable', async () => {
    const reason = 'No OS keyring is available'
    const noKeyring: SecretCodec = { ...fakeCodec(false), unavailableReason: () => reason }
    const path = tempConfigPath()
    const boot = resolveBootBackend(path, {}, recordingLog().log)
    const s = createBackendSettingsStore({ boot, codec: noKeyring, log: recordingLog().log })
    expect(s.get().encryptionUnavailableReason).toBe(reason)
    expect(await s.set({ remoteUrl: 'https://adf.example.com', remoteToken: TOKEN })).toMatchObject({ ok: false, code: 'encryption_unavailable', error: reason })
  })

  it('serializes concurrent saves so none is lost', async () => {
    const path = tempConfigPath()
    const boot = resolveBootBackend(path, {}, recordingLog().log)
    const s = createBackendSettingsStore({ boot, codec, log: recordingLog().log })
    const results = await Promise.all([
      s.set({ keepDaemonRunning: true }),
      s.set({ remoteUrl: 'https://adf.example.com' }),
      s.set({ remoteToken: TOKEN }),
    ])
    expect(results.every((r) => r.ok)).toBe(true)
    const onDisk = JSON.parse(readFileSync(path, 'utf-8'))
    expect(onDisk).toMatchObject({ keepDaemonRunning: true, remote: { url: 'https://adf.example.com' } })
    expect(onDisk.remote.token).toMatch(/^safe:/)
  })

  it('keeps the previous state when the write fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-backend-config-'))
    const blocker = join(dir, 'not-a-dir')
    writeFileSync(blocker, '')
    const boot = resolveBootBackend(backendConfigPath(blocker), {}, recordingLog().log)
    const rec = recordingLog()
    const s = createBackendSettingsStore({ boot, codec, log: rec.log })
    const result = await s.set({ remoteUrl: 'https://adf.example.com', remoteToken: TOKEN })
    expect(result).toMatchObject({ ok: false, code: 'write_failed' })
    expect(s.get().configured).toMatchObject({ remoteUrl: null, remoteTokenSaved: false })
    expect(rec.lines.join('\n')).not.toContain(TOKEN)
  })
})

describe('the saved connection in use (settings-scopes.md §5.2)', () => {
  it('remote.name (an older remote-mode file, for the migration) and insecureHttpOrigins are read back; a bad name or origin is dropped and said so', () => {
    const ok = normalizeBackendConfig({ v: 1, mode: 'remote', remote: { name: 'box-1' }, insecureHttpOrigins: ['http://192.168.1.20:7385', 'not a url', 'http://192.168.1.20:7385/path'] })
    expect(ok.config.remote.name).toBe('box-1')
    expect(ok.config.insecureHttpOrigins).toEqual(['http://192.168.1.20:7385'])
    expect(ok.warnings).toEqual([])
    const bad = normalizeBackendConfig({ v: 1, mode: 'remote', remote: { name: 'a\nb' } })
    expect(bad.config.remote.name).toBeUndefined()
    expect(bad.dropped).toContain('the saved connection name, which was not valid')
  })

  it('trustInsecureOrigin records an origin once; anything but an origin is refused', () => {
    const once = applyBackendPatch(defaultBackendConfig(), { trustInsecureOrigin: 'http://192.168.1.20:7385' }, { codec: fakeCodec() })
    expect(once.ok && once.config.insecureHttpOrigins).toEqual(['http://192.168.1.20:7385'])
    const twice = applyBackendPatch((once as { config: StudioBackendConfig }).config, { trustInsecureOrigin: 'http://192.168.1.20:7385' }, { codec: fakeCodec() })
    expect(twice.ok && twice.changes).toEqual([])
    expect(applyBackendPatch(defaultBackendConfig(), { trustInsecureOrigin: 'http://192.168.1.20:7385/x' }, { codec: fakeCodec() })).toMatchObject({ ok: false, code: 'invalid_patch' })
  })
})
