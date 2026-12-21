// Run with the repository's supported Node version. Never include a workspace,
// secrets or an ADF file in the context sent to the Podman machine.
import { execFileSync } from 'node:child_process'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_COMPUTE_SETTINGS } from '../../src/shared/constants/compute-defaults.ts'

const [vmm, kernel] = process.argv.slice(2)
if (!vmm || !kernel) throw new Error('Usage: node scripts/firecracker/build.mjs <firecracker> <guest-kernel>')
const context = await mkdtemp(join(tmpdir(), 'adf-firecracker-'))
try {
  for (const file of ['init', 'vm.py', 'network.sh', 'Containerfile']) {
    await copyFile(join(import.meta.dirname, file), join(context, file))
  }
  await copyFile(vmm, join(context, 'firecracker'))
  await copyFile(kernel, join(context, 'kernel'))
  const packages = [...DEFAULT_COMPUTE_SETTINGS.containerPackages, 'dbus-x11', 'desktop-file-utils', 'x11-xserver-utils', 'socat']
  await writeFile(join(context, 'packages'), packages.join('\n') + '\n')
  const tag = 'localhost/adf-firecracker:local'
  execFileSync('podman', ['build', '-t', tag, context], { stdio: 'inherit', windowsHide: true })
  execFileSync('podman', ['image', 'inspect', '--format', '{{.Id}}', tag], { stdio: 'inherit', windowsHide: true })
} finally {
  await rm(context, { recursive: true, force: true })
}
