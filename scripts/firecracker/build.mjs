// Run with the repository's supported Node version. Never include a workspace,
// secrets or an ADF file in the context sent to the Podman machine.
import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_COMPUTE_SETTINGS } from '../../src/shared/constants/compute-defaults.ts'

const [vmm, kernel, jailer] = process.argv.slice(2)
if (!vmm || !kernel) throw new Error('Usage: node scripts/firecracker/build.mjs <firecracker|--qemu> <guest-kernel> [matching-jailer]')
if (vmm === '--qemu' && jailer) throw new Error('The Firecracker jailer cannot run QEMU.')
const mode = vmm === '--qemu' ? 'qemu' : jailer ? 'jailer' : 'firecracker'
const context = await mkdtemp(join(tmpdir(), 'adf-firecracker-'))
try {
  for (const file of ['init', 'vm.py', 'network.sh', 'Containerfile']) {
    await copyFile(join(import.meta.dirname, file), join(context, file))
  }
  await mkdir(join(context, 'bin'))
  if (vmm !== '--qemu') await copyFile(vmm, join(context, 'bin', 'firecracker'))
  if (jailer) await copyFile(jailer, join(context, 'bin', 'jailer'))
  await copyFile(kernel, join(context, 'bin', 'kernel'))
  const packages = [...DEFAULT_COMPUTE_SETTINGS.containerPackages, 'libnss3-tools', 'openssl', 'dbus-x11', 'desktop-file-utils', 'x11-xserver-utils', 'socat',
    'libegl-mesa0', 'libgl1-mesa-dri', 'libgles2', 'python3-websocket', 'python3-oauthlib', 'python3-requests-oauthlib']
  await writeFile(join(context, 'packages'), packages.join('\n') + '\n')
  const tag = 'localhost/adf-firecracker:local'
  execFileSync('podman', ['build', '--build-arg', 'VMM=' + mode, '-t', tag, context], { stdio: 'inherit', windowsHide: true })
  execFileSync('podman', ['image', 'inspect', '--format', '{{.Id}}', tag], { stdio: 'inherit', windowsHide: true })
} finally {
  await rm(context, { recursive: true, force: true })
}
