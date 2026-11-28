// Verify a published ADF Studio release from the outside:
//   node scripts/verify-release.mjs <tag> [--dir <downloadDir>]
//
// Two separate checks, reported in separate columns:
// - attestation: GitHub build provenance. The bytes were built by
//   release.yml from <tag> (gh attestation verify, signer workflow and source
//   ref pinned). Says nothing about OS code signing.
// - OS signature: the identity macOS/Windows check at install time. Only the
//   macOS dmgs are checked, and only on a macOS host. Windows Authenticode,
//   SmartScreen and Linux first run are reported as not run.
//
// Exits nonzero if a package is missing, an attestation fails, or (on macOS)
// a DMG's app fails codesign, spctl or stapler. Without --dir, downloads go to
// a temporary directory that is removed afterwards.
//
// Downloaded files are treated as data: nothing is executed. Dmgs are mounted
// read-only for codesign/spctl inspection and always detached.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = 'christianbalevski/adf'
const SIGNER_WORKFLOW = `${REPO}/.github/workflows/release.yml`

/**
 * Every package release.yml attests (matrix installer-paths), as GitHub
 * release asset names. tests/unit/release-verification.test.ts keeps this in
 * sync with the workflow and electron-builder.yml.
 */
export function expectedPackages(version) {
  return [
    `ADF-Studio-${version}-arm64.dmg`,
    `ADF-Studio-${version}-universal.dmg`,
    `ADF-Studio-${version}-arm64.zip`,
    `ADF-Studio-${version}-universal.zip`,
    `ADF-Studio-Setup-${version}.exe`,
    `adf-studio_${version}_amd64.deb`,
    `ADF-Studio-${version}.AppImage`,
  ]
}

function run(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true })
  return { ok: !r.error && r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? r.error.message : ''}`.trim() }
}

// Tools print a "Processing: <path>" banner first; the verdict is the last line.
function lastLine(text) {
  return (text.split('\n').filter((l) => l.trim()).pop() ?? '').trim().replace(/\|/g, '/')
}

function verifyAttestation(file, tag) {
  const r = run('gh', [
    'attestation', 'verify', file, '-R', REPO,
    '--signer-workflow', SIGNER_WORKFLOW,
    '--source-ref', `refs/tags/${tag}`,
  ])
  if (!r.ok) return { pass: false, text: 'FAIL', note: lastLine(r.out) }
  return { pass: true, text: 'pass', note: '' }
}

function checkDmg(file) {
  const mount = mkdtempSync(join(tmpdir(), 'adf-dmg-'))
  const attach = run('hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mount, file])
  if (!attach.ok) {
    rmdirSync(mount)
    return { text: 'FAIL', note: `hdiutil attach: ${lastLine(attach.out)}` }
  }
  const results = []
  try {
    const app = readdirSync(mount).find((n) => n.endsWith('.app'))
    if (!app) {
      results.push(['app', false, 'no .app in dmg'])
    } else {
      const appPath = join(mount, app)
      const cs = run('codesign', ['--verify', '--deep', '--strict', appPath])
      results.push(['codesign', cs.ok, cs.ok ? '' : lastLine(cs.out)])
      const sp = run('spctl', ['-a', '-vv', '-t', 'exec', appPath])
      // spctl prints "source=Notarized Developer ID" and "origin=..." on success.
      const source = /source=(.*)/.exec(sp.out)?.[1]?.trim()
      results.push(['spctl', sp.ok, sp.ok ? source ?? '' : lastLine(sp.out)])
      const appSt = run('xcrun', ['stapler', 'validate', appPath])
      results.push(['app stapler', appSt.ok, appSt.ok ? '' : lastLine(appSt.out)])
    }
  } finally {
    const detach = run('hdiutil', ['detach', mount])
    if (!detach.ok) run('hdiutil', ['detach', '-force', mount])
    try { rmdirSync(mount) } catch { /* still mounted; leave it */ }
  }
  // The verdict is the app's: Gatekeeper evaluates the notarized, stapled app
  // when it is launched. electron-builder does not sign the dmg container by
  // default, so its ticket is reported as information, not as a failure.
  const allOk = results.every(([, ok]) => ok)
  const st = run('xcrun', ['stapler', 'validate', file])
  const note = [
    ...results.map(([name, ok, detail]) => `${name} ${ok ? 'ok' : 'FAIL'}${detail ? ` (${detail})` : ''}`),
    `dmg container ${st.ok ? 'stapled' : 'not stapled (not part of the verdict)'}`,
  ].join('; ')
  return { text: allOk ? 'pass' : 'FAIL', note }
}

function osSignature(file, isMac) {
  if (file.endsWith('.dmg')) return isMac ? checkDmg(file) : { text: 'not run', note: 'host is not macOS' }
  if (file.endsWith('.zip')) return { text: 'not run', note: 'updater zip; signature not inspected here (same app as the dmg)' }
  if (file.endsWith('.exe')) return { text: 'not run', note: 'Windows Authenticode/SmartScreen not checked by this script' }
  return { text: 'not run', note: 'no OS signature check for Linux packages; first run not tested' }
}

function main(argv) {
  const tag = argv[0]
  if (!tag || !/^v\d+\.\d+\.\d+/.test(tag)) {
    console.error('usage: node scripts/verify-release.mjs <tag> [--dir <downloadDir>]')
    return 2
  }
  const dirIdx = argv.indexOf('--dir')
  if (dirIdx >= 0 && !argv[dirIdx + 1]) { console.error('--dir needs a path'); return 2 }
  const dir = dirIdx >= 0 ? argv[dirIdx + 1] : mkdtempSync(join(tmpdir(), `adf-release-${tag}-`))
  try {
    return verify(tag, dir)
  } finally {
    if (dirIdx < 0) rmSync(dir, { recursive: true, force: true })
  }
}

function verify(tag, dir) {
  mkdirSync(dir, { recursive: true })
  const packages = expectedPackages(tag.slice(1))

  const list = run('gh', ['release', 'view', tag, '-R', REPO, '--json', 'assets', '--jq', '.assets[].name'])
  if (!list.ok) { console.error(`Could not list release ${tag}: ${list.out}`); return 1 }
  const assets = new Set(list.out.split('\n').map((s) => s.trim()))
  const missing = packages.filter((p) => !assets.has(p))
  if (missing.length) { console.error(`Release ${tag} is missing: ${missing.join(', ')}`); return 1 }
  const todo = packages.filter((p) => !existsSync(join(dir, p)))
  if (todo.length) {
    const args = ['release', 'download', tag, '-R', REPO, '--dir', dir]
    for (const p of todo) args.push('--pattern', p)
    console.error(`Downloading ${todo.length} package(s) to ${dir}`)
    const dl = run('gh', args)
    if (!dl.ok) { console.error(`gh release download failed: ${dl.out}`); return 1 }
  }

  const isMac = process.platform === 'darwin'
  const rows = []
  let failed = false
  for (const name of packages) {
    const file = join(dir, name)
    const att = verifyAttestation(file, tag)
    const sig = osSignature(file, isMac)
    if (!att.pass || sig.text === 'FAIL') failed = true
    const notes = [att.note && `attestation: ${att.note}`, sig.note].filter(Boolean).join('; ')
    rows.push([name, att.text, sig.text, notes])
  }

  console.log(`## ${tag} release verification\n`)
  console.log(`Attestation = build provenance (built by ${SIGNER_WORKFLOW} at refs/tags/${tag}). OS signature = code-signing identity checked by the OS. They are separate checks.\n`)
  console.log('| package | attestation | OS signature | notes |')
  console.log('| --- | --- | --- | --- |')
  for (const r of rows) console.log(`| ${r.join(' | ')} |`)
  console.log('\nNot run: Windows Authenticode/SmartScreen (needs a Windows host), Linux first-run install.')
  return failed ? 1 : 0
}

// Run only when executed directly, so the test can import expectedPackages.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
