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
    throw new Error('Firecracker requires ADF_FIRECRACKER_IMAGE with the full local supervisor image ID. Build the image on a Linux Podman engine with KVM.')
  }
  return image
}

export const headlessOnly = 'Firecracker requires compute.browser=false. Disable the desktop or ask the owner to select Podman.'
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
  cwd?: string; interactive?: boolean; envFile?: string; timeout?: number
} = {}): string[] {
  const vm = isFirecracker(name)
  const args = ['exec']
  if (opts.interactive) args.push('-i')
  if (opts.cwd && !vm) args.push('-w', opts.cwd)
  if (opts.envFile) args.push('--env-file', opts.envFile)
  args.push(name)
  if (vm) args.push(...vmClient, 'exec', opts.cwd || '/', String(opts.timeout ?? 0))
  return [...args, ...command]
}

type Run = (args: string[], timeout?: number) => Promise<{ code: number; stderr: string; stdout: string }>

export async function startVm(run: Run, name: string, labels: string[], memory: string[]): Promise<void> {
  const result = await run([
    'run', '-d', '--name', name, '--pull=never', '--network=none', '--device=/dev/kvm',
    '--cap-drop=all', '--security-opt=no-new-privileges', '--log-driver=none', ...memory, ...labels,
    '--label', 'io.adf.backend=firecracker', firecrackerImage(),
  ], 120_000)
  if (result.code !== 0) throw new Error(`Firecracker requires a Linux Podman engine with usable /dev/kvm and a local supervisor image. ${result.stderr}`)
}

export async function verifyVm(run: Run, name: string): Promise<void> {
  const info = await run(['container', 'inspect', name, '--format', '{{.Image}} {{index .Config.Labels "io.adf.backend"}}'])
  if (info.code || info.stdout.trim().replace(/^sha256:/, '') !== firecrackerImage() + ' firecracker') {
    throw new Error('Cannot verify the Firecracker supervisor image. Check the engine and image ID before reusing this disk.')
  }
}

export async function readyVm(run: Run, name: string): Promise<void> {
  await verifyVm(run, name)
  const ready = await run(['exec', name, ...vmClient, 'ready'], 35_000)
  if (ready.code || ready.stdout.trim() !== 'ready') {
    throw new Error('Firecracker guest unavailable. Check KVM access, kernel, guest image and vsock. ' + ready.stderr.slice(-300))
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
