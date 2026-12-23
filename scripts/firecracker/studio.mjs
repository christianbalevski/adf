// Run after npm run build with a disposable Podman engine and a desktop (or Xvfb).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import electron from 'electron'
import { _electron } from 'playwright-core'

const podman = (...args) => execFileSync('podman', args, {
  windowsHide: true, encoding: 'utf8', timeout: 180000,
}).trim()
const dir = await mkdtemp(join(tmpdir(), 'adf-studio-'))
const name = 'studio-' + randomUUID()
let app, container
try {
  container = podman('run', '-d', '--network=none', '--name', name, 'docker.io/library/debian:bookworm-slim', 'sleep', '600')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(ADF_|ELECTRON_|NODE_OPTIONS)/i.test(key)))
  // Xvfb has no desktop keyring. Use Studio's test-only storage in the
  // disposable profile so the native first-launch dialog doesn't block CI.
  // ADF_COMPUTE stays unset. The target and all probes use real Podman.
  if (process.platform === 'linux') {
    const keyring = join(dir, 'test-keyring')
    await writeFile(keyring, 'available')
    Object.assign(env, { ADF_TEST_SEAMS: '1', ADF_TEST_MOCK_SAFE_STORAGE: keyring })
  }
  app = await _electron.launch({
    executablePath: electron,
    // Match the existing Xvfb benchmark on disposable Ubuntu CI runners only.
    args: [...(process.platform === 'linux' && process.env.GITHUB_ACTIONS === 'true' ? ['--no-sandbox'] : []),
      '--use-mock-keychain', '--user-data-dir=' + dir, '.'],
    env: {
      ...env, ADF_USER_DATA_DIR: dir, ADF_KEYCHAIN: '0', ADF_STUDIO_BACKEND: 'embedded',
      ADF_TEMP_DIR: join(dir, 'tmp'), ADF_LEASE_DIR: join(dir, 'leases'),
    },
  })
  const page = await app.firstWindow()
  page.setDefaultTimeout(30000)
  const exact = text => page.getByText(text, { exact: true }).first()
  await page.waitForSelector('#root > *').catch(error => {
    console.error('Studio startup failed', app.windows().map(w => new URL(w.url()).protocol))
    throw error
  })
  await page.keyboard.press('ControlOrMeta+,')
  await exact('Compute').click()
  const network = page.getByLabel('Guest network')
  assert.equal(await network.inputValue(), 'none')
  await network.selectOption('public')
  await exact('Save defaults').click()
  await exact('Public network').waitFor()
  await exact('Allow').click()
  await page.getByText(/Active settings differ/).waitFor()
  await page.getByText(/Active policy · Offline/).waitFor()
  await network.selectOption('none')
  await exact('Save defaults').click()
  await page.getByText(/Active settings differ/).waitFor({ state: 'hidden' })
  console.log(process.platform, 'Studio confirmed public VM policy, distinguished active settings and restored offline')
  await exact('Advanced').click()
  await exact('Add target').click()
  await page.getByPlaceholder('Local Python tools').fill('Studio E2E')
  await page.locator('select').filter({ has: page.locator('option[value="docker"]') }).selectOption('podman')
  await page.getByPlaceholder('my-running-container').fill(name)
  await page.getByPlaceholder('/workspace', { exact: true }).fill('/tmp')
  await exact('Test and add').click()
  await exact('Studio E2E').waitFor()
  await page.getByPlaceholder('Search agents and environments').fill(name)
  await exact('Studio E2E').click()
  await exact('Environment details').waitFor()
  await exact('Network · Target managed').waitFor()
  await page.getByText(/^Activity \(/).click()
  await exact('Inspect').click()
  await page.locator('pre').filter({ hasText: container }).waitFor()
  await page.getByLabel('Close container details').click()
  await exact('Test').click()
  await exact('running').waitFor()
  podman('kill', container)
  await exact('Test').click()
  await exact('stopped').waitFor()
  console.log(process.platform, 'Studio registered and inspected the pinned Podman target and detected shutdown')
} finally {
  try { await app?.close() } finally {
    if (container) podman('rm', '-f', container)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }
}
