import { createHash, randomUUID } from 'node:crypto'

/** Owner policy only. Keep the ordinary Podman disk intact across opt-in
 * and rollback. The full ID also makes the VM independent of agent renames. */
export function firecrackerName(agentId: string): string | undefined {
  if (!agentId || !process.env.ADF_FIRECRACKER_AGENTS?.split(',').some(id => id.trim() === agentId)) return
  return 'adf-fc-' + createHash('sha256').update(agentId).digest('hex')
}

export function isFirecracker(name: string): boolean {
  return /^adf-fc-[a-f0-9]{64}$/.test(name)
}

export function firecrackerImage(): string {
  const image = process.env.ADF_FIRECRACKER_IMAGE?.replace(/^sha256:/, '')
  if (!image || !/^[a-f0-9]{64}$/.test(image)) {
    throw new Error('Firecracker requires ADF_FIRECRACKER_IMAGE with the full local supervisor image ID. Build the image on the configured Linux Podman engine.')
  }
  return image
}

export function vmMonitor(): 'firecracker' | 'jailer' | 'qemu' {
  const mode = process.env.ADF_FIRECRACKER_VMM ?? 'firecracker'
  if (mode !== 'firecracker' && mode !== 'jailer' && mode !== 'qemu') {
    throw new Error('Use firecracker, jailer or qemu for ADF_FIRECRACKER_VMM.')
  }
  return mode
}

export function vmNetwork(): 'public' | 'none' {
  const mode = process.env.ADF_FIRECRACKER_NETWORK ?? 'none'
  if (mode !== 'none' && mode !== 'public') throw new Error('Use public or none for ADF_FIRECRACKER_NETWORK.')
  return mode
}

export const vmClient = ['/usr/bin/python3', '-I', '/opt/adf/vm.py']

/** Never let a server control the supervisor's PATH, dynamic linker, Python
 * environment or environment-file syntax. Only this one opaque value crosses. */
export function containerEnvFile(name: string, entries: [string, string][]): string {
  if (isFirecracker(name)) {
    return 'ADF_GUEST_ENV=' + Buffer.from(JSON.stringify(Object.fromEntries(entries))).toString('base64') + '\n'
  }
  return entries.map(([k, v]) => `${k}=${v}`).join('\n') + '\n'
}

export function containerExec(name: string, command: string[], opts: {
  detached?: boolean; cwd?: string; interactive?: boolean; envFile?: string; timeout?: number
} = {}): string[] {
  const vm = isFirecracker(name)
  const args = ['exec']
  if (opts.detached) args.push('-d')
  if (opts.interactive) args.push('-i')
  if (opts.cwd && !vm) args.push('-w', opts.cwd)
  if (opts.envFile) args.push('--env-file', opts.envFile)
  args.push(name)
  if (vm) args.push(...vmClient, 'exec', opts.cwd || '/', String(opts.timeout ?? 0))
  return [...args, ...command]
}

type Run = (args: string[], timeout?: number) => Promise<{ code: number; stderr: string; stdout: string }>

export async function startVm(run: Run, name: string, labels: string[], memory: string[], limitMb: number): Promise<void> {
  const network = vmNetwork()
  const monitor = vmMonitor()
  const image = firecrackerImage()
  // Older Firecracker images predate the monitor label and only support
  // the original capability set. Never grant jailer privileges implicitly.
  const info = await run(['image', 'inspect', '--format', '{{index .Labels "io.adf.vmm"}}', image])
  if (info.code || (info.stdout.trim() || 'firecracker') !== monitor) {
    throw new Error(`Check the pinned local image ID and ADF_FIRECRACKER_VMM. Expected a ${monitor} image.`)
  }
  const setup = network === 'public'
    ? ['--network=bridge', '--sysctl', 'net.ipv4.ip_forward=1']
    : ['--network=none']
  if (network === 'public' || monitor === 'qemu') setup.push('--device=/dev/net/tun', '--cap-add=NET_ADMIN')
  if (monitor !== 'qemu') setup.push('--device=/dev/kvm')
  if (monitor === 'jailer') {
    setup.push('--cap-add=SYS_ADMIN', '--cap-add=MKNOD', '--cap-add=SYS_CHROOT', '--cap-add=CHOWN',
      '--cap-add=DAC_OVERRIDE', '--tmpfs=/srv/jailer:rw,dev,exec,nosuid,size=64m')
  }
  const ram = Math.min(2048, limitMb ? limitMb - 128 : 2048)
  const result = await run([
    'run', '-d', '--name', name, '--pull=never', '--env', `ADF_VM_VMM=${monitor}`,
    '--cap-drop=all', '--cap-add=SETUID', '--cap-add=SETGID', ...setup,
    '--cpus=2', '--pids-limit=256', '--env', `ADF_VM_RAM=${ram}`, '--env', `ADF_VM_NETWORK=${network}`,
    '--label', `io.adf.network=${network}`,
    '--security-opt=no-new-privileges', '--log-driver=none', ...memory, ...labels,
    '--label', `io.adf.backend=${monitor}`, image,
  ], 120_000)
  if (result.code !== 0) {
    const device = monitor === 'qemu' ? '/dev/net/tun' : '/dev/kvm'
    throw new Error(`Cannot start ${monitor}. Check ${device} and the Linux Podman engine. ${result.stderr}`)
  }
}

export async function verifyVm(run: Run, name: string): Promise<void> {
  const info = await run(['container', 'inspect', name, '--format', '{{.Image}} {{index .Config.Labels "io.adf.backend"}} {{index .Config.Labels "io.adf.network"}}'])
  if (info.code || info.stdout.trim().replace(/^sha256:/, '') !== [firecrackerImage(), vmMonitor(), vmNetwork()].join(' ')) {
    throw new Error('Cannot verify the VM supervisor image, monitor or network policy. Check the engine, network mode and image ID before reusing this disk.')
  }
}

export async function readyVm(run: Run, name: string): Promise<void> {
  await verifyVm(run, name)
  const ready = await run(['exec', name, ...vmClient, 'ready'], 125_000)
  if (ready.code || ready.stdout.trim() !== 'ready') {
    throw new Error(`${vmMonitor()} guest unavailable. Check engine permissions, kernel and guest image. ${ready.stderr.slice(-300)}`)
  }
}

/** Podman cp sees only a disposable supervisor staging directory. The
 * guest never chooses a supervisor path. No archives are unpacked on host. */
export async function vmCopy(run: Run, name: string, host: string, guest: string, upload: boolean): Promise<void> {
  const dir = '/tmp/adf-' + randomUUID()
  const file = dir + '/data'
  const checked = async (args: string[]) => {
    const result = await run(args, 120_000)
    if (result.code) throw new Error('Firecracker transfer failed. ' + result.stderr.slice(-300))
  }
  await checked(['exec', name, 'mkdir', '-m', '700', dir])
  try {
    if (upload) await checked(['cp', host, name + ':' + file])
    await checked(['exec', name, ...vmClient, upload ? 'put' : 'get', file, guest])
    if (!upload) await checked(['cp', name + ':' + file, host])
  } finally {
    await run(['exec', name, 'rm', '-rf', dir])
  }
}
