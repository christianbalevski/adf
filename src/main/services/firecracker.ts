import type { NetworkRule } from '../../shared/utils/agent-network'
import { carriedDisk, NETWORK_RULE_LABEL, readNetworkRuleKey } from './container-network'
import { activePolicy } from './compute-policy'
import { usesVm } from '../../shared/utils/compute-policy'
import { createHash, randomUUID } from 'node:crypto'

/** Owner policy only. Keep the ordinary Podman disk intact across opt-in
 * and rollback. The full ID also makes the VM independent of agent renames. */
export function firecrackerName(agentId: string): string | undefined {
  if (!agentId || !usesVm(agentId, activePolicy())) return
  return 'adf-fc-' + createHash('sha256').update(agentId).digest('hex')
}

export function isFirecracker(name: string): boolean {
  return /^adf-fc-[a-f0-9]{64}$/.test(name)
}

export function firecrackerImage(): string {
  const image = activePolicy().vmImage.replace(/^sha256:/, '')
  if (!image || !/^[a-f0-9]{64}$/.test(image)) {
    throw new Error('VM compute requires ADF_FIRECRACKER_IMAGE with the full local supervisor image ID. Build the image on the configured Linux Podman engine.')
  }
  return image
}

export function vmMonitor(): 'firecracker' | 'jailer' | 'qemu' {
  const mode = activePolicy().vmMonitor
  if (mode !== 'firecracker' && mode !== 'jailer' && mode !== 'qemu') {
    throw new Error('Use firecracker, jailer or qemu for ADF_FIRECRACKER_VMM.')
  }
  return mode
}

/** An agent with a limit has no network. Its allowed sites go through the relay (network-relay.ts). */
export function vmNetwork(rule: NetworkRule | undefined): 'public' | 'none' {
  if (rule) return 'none'
  const mode = activePolicy().vmNetwork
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

type Run = (args: string[], timeout?: number, signal?: AbortSignal) => Promise<{ code: number; stderr: string; stdout: string; timedOut?: boolean }>

/** Time for the guest to end its processes and flush its disk. vm.py gives
 * up a little earlier, so that it can report a flush that did not finish. */
const vmStopSeconds = 60
/** vm.py's exit status when it could not confirm the flush. */
const notFlushed = '75'
const diskPath = '/opt/adf/disk'
/** Holds the replaced supervisor until the new one has booted the disk. */
const previousVm = (name: string) => name + '.previous'

/** False only when Podman confirms there is no such container. */
async function containerExists(run: Run, name: string): Promise<boolean> {
  const result = await run(['container', 'exists', name])
  if (result.code === 0) return true
  if (result.code === 1 && !result.stderr && !result.timedOut) return false
  throw new Error('Could not check ' + name + '. Check Podman and retry. ' + result.stderr)
}

/** Whether this name has no environment yet, not even one whose upgrade or
 * change of network limit was interrupted. Only then may it be given a new disk. */
export async function isNewEnvironment(run: Run, name: string): Promise<boolean> {
  if (await containerExists(run, name)) return false
  return isFirecracker(name) ? !await containerExists(run, previousVm(name)) : !await carriedDisk(run, name)
}

interface VmState { status: string; image: string; policy: string; disk: string; spare: string; rule: string }

async function inspectVm(run: Run, name: string): Promise<VmState | null> {
  if (!await containerExists(run, name)) return null
  const info = await run(['container', 'inspect', name, '--format', [
    '{{.State.Status}}', '{{.Image}}', '{{index .Config.Labels "io.adf.backend"}} {{index .Config.Labels "io.adf.network"}}',
    `{{range .Mounts}}{{if eq .Destination "${diskPath}"}}{{.Name}}{{end}}{{end}}`, '{{index .Config.Labels "io.adf.spare"}}',
    `{{index .Config.Labels "${NETWORK_RULE_LABEL}"}}`,
  ].join('|')])
  if (info.code) throw new Error('Could not inspect ' + name + '. ' + info.stderr)
  const [status, image, policy, disk, spare, rule] = info.stdout.trim().split('|')
  return { status, image: image.replace(/^sha256:/, ''), policy, disk, spare, rule: readNetworkRuleKey(rule) }
}

/** Also waits for a stop that is already in progress. */
export async function stopVm(run: Run, name: string) {
  const result = await run(['stop', '-t', String(vmStopSeconds), name], (vmStopSeconds + 15) * 1000)
  if (result.code === 0) {
    const exit = await run(['container', 'inspect', name, '--format', '{{.State.ExitCode}}'])
    if (exit.stdout.trim() === notFlushed) console.warn('[Compute] The VM stopped before it confirmed that its disk was flushed. Recent writes may be missing.', name)
  }
  return result
}

/** Remove a container and, for a VM, the disk it uses. A disk another
 * container still uses stays: Podman refuses to remove it. */
export async function removeWithDisk(run: Run, name: string) {
  const disk = (await inspectVm(run, name))?.disk
  // Nothing in it is kept, so do not wait for an orderly stop.
  const removed = await run(['rm', '-f', '-t', '0', name])
  if (removed.code || !disk) return removed
  const volume = await run(['volume', 'rm', disk])
  if (volume.code && !/no such volume|being used/.test(volume.stderr)) {
    throw new Error(`Removed ${name} but not its disk. Run podman volume rm ${disk}. ${volume.stderr}`)
  }
  return removed
}

/** Remove an agent's VM, including what an interrupted upgrade left. */
export async function removeVm(run: Run, name: string) {
  // First, so that a failure in between cannot bring the old VM back.
  if (await containerExists(run, previousVm(name))) {
    const previous = await removeWithDisk(run, previousVm(name))
    if (previous.code) return previous
  }
  return removeWithDisk(run, name)
}

async function checkVmImage(run: Run): Promise<void> {
  const monitor = vmMonitor()
  // Never grant jailer privileges implicitly.
  const info = await run(['image', 'inspect', '--format', '{{index .Labels "io.adf.vmm"}} {{index .Labels "io.adf.disk"}}', firecrackerImage()])
  const [vmm, disk] = info.stdout.trim().split(' ')
  if (info.code || vmm !== monitor) {
    throw new Error(`Check the pinned local image ID and ADF_FIRECRACKER_VMM. Expected a ${monitor} image.`)
  }
  if (disk !== 'volume') throw new Error('This VM image predates separate disks. Build a new one with scripts/firecracker/build.mjs.')
}

interface VmOptions {
  labels: string[]; memory: string[]; limitMb: number
  network: 'public' | 'none'
  /** networkRuleKey of the agent's limit. */
  rule: string
}

async function createVm(run: Run, name: string, { labels, memory, limitMb, network, rule }: VmOptions, existingDisk?: string): Promise<void> {
  const monitor = vmMonitor()
  let appArmor = false
  if (monitor === 'jailer') {
    const security = await run(['info', '--format', '{{.Host.Security.AppArmorEnabled}}'])
    if (security.code || !['true', 'false'].includes(security.stdout.trim())) {
      throw new Error('Cannot determine AppArmor support on the Podman engine for the jailer.')
    }
    appArmor = security.stdout.trim() === 'true'
  }
  const disk = existingDisk ?? 'adf-disk-' + randomUUID()
  if (!existingDisk) {
    const volume = await run(['volume', 'create', '--label', 'io.adf.managed=true', '--label', `io.adf.vm=${name}`, disk])
    if (volume.code) throw new Error('Could not create a VM disk. ' + volume.stderr)
  }
  const setup = network === 'public'
    ? ['--network=bridge', '--sysctl', 'net.ipv4.ip_forward=1']
    : ['--network=none']
  if (network === 'public' || monitor === 'qemu') setup.push('--device=/dev/net/tun', '--cap-add=NET_ADMIN')
  if (monitor !== 'qemu') setup.push('--device=/dev/kvm')
  if (monitor === 'jailer') {
    // The default container profile denies the jailer's bind mounts. Require
    // the administrator-loaded profile, with no unconfined fallback.
    if (appArmor) setup.push('--security-opt=apparmor=adf-firecracker-jailer')
    setup.push('--cap-add=SYS_ADMIN', '--cap-add=MKNOD', '--cap-add=SYS_CHROOT', '--cap-add=CHOWN',
      '--cap-add=DAC_OVERRIDE', '--tmpfs=/srv/jailer:rw,dev,exec,nosuid,size=64m')
  }
  const ram = Math.min(2048, limitMb ? limitMb - 128 : 2048)
  const result = await run([
    'run', '-d', '--name', name, '--pull=never', '--env', `ADF_VM_VMM=${monitor}`,
    `--mount=type=volume,source=${disk},destination=${diskPath}`, `--stop-timeout=${vmStopSeconds}`,
    '--cap-drop=all', '--cap-add=SETUID', '--cap-add=SETGID', ...setup,
    '--cpus=2', '--pids-limit=256', '--env', `ADF_VM_RAM=${ram}`, '--env', `ADF_VM_NETWORK=${network}`,
    '--label', `io.adf.network=${network}`, ...(rule === 'none' ? [] : ['--label', `${NETWORK_RULE_LABEL}=${rule}`]),
    '--security-opt=no-new-privileges', '--log-driver=none', ...memory, ...labels,
    '--label', `io.adf.backend=${monitor}`, firecrackerImage(),
  ], 120_000)
  if (result.code !== 0) {
    // Refused, and kept, if Podman did create the container.
    if (!existingDisk) await run(['volume', 'rm', disk])
    const device = monitor === 'qemu' ? '/dev/net/tun' : '/dev/kvm'
    const profile = appArmor ? ' Load scripts/firecracker/adf-firecracker-jailer.apparmor on the engine.' : ''
    throw new Error(`Cannot start ${monitor}. Check ${device} and the Linux Podman engine.${profile} ${result.stderr}`)
  }
}

function verifyVm(vm: VmState | null, network: string, image = firecrackerImage()): asserts vm is VmState {
  if (vm?.image !== image || vm.policy !== [vmMonitor(), network].join(' ')) {
    throw new Error('Cannot verify the VM supervisor image, monitor or network policy. Check the engine, network mode and image ID before reusing this disk.')
  }
}

async function resumeVm(run: Run, name: string, vm: VmState, network: VmOptions['network']): Promise<void> {
  verifyVm(vm, network)
  if (vm.status === 'stopping') await stopVm(run, name)
  if (vm.status !== 'running') {
    const result = await run(['start', name], 120_000)
    if (result.code) throw new Error(result.stderr || 'Virtual machine could not start. Check engine access.')
  }
  await readyVm(run, name, network)
}

/** Create, start or reuse an agent's VM. A new supervisor image, or another
 * network limit, gets a new container that takes over the existing disk. Returns the spare record a replaced VM leaves behind.
 *
 * An upgrade keeps the old container, renamed, until the new one has booted
 * the disk. Podman therefore always knows which disk is the agent's, and the
 * next start can finish or undo an interrupted upgrade. */
export async function ensureVm(run: Run, name: string, options: VmOptions & {
  /** Another runtime uses this VM, so it must not be replaced. */
  shared: () => Promise<boolean>
  onBoot: (detail: string) => void
}): Promise<string | undefined> {
  let current = await inspectVm(run, name)
  let previous = await inspectVm(run, previousVm(name))
  const upToDate = (vm: VmState) => vm.image === firecrackerImage() && vm.rule === options.rule
  if (!previous && (!current || upToDate(current))) {
    if (current) {
      if (current.status !== 'running') options.onBoot('Booting virtual machine')
      return resumeVm(run, name, current, options.network).then(() => undefined)
    }
    options.onBoot('Booting virtual machine')
    await checkVmImage(run)
    await createVm(run, name, options)
    await readyVm(run, name, options.network)
    return
  }

  const old = previous ?? current!
  // Only the image or the agent's network limit may differ. Monitor and network are the owner's policy.
  const limited = old.rule !== options.rule
  verifyVm(old, limited ? old.policy.split(' ')[1] : options.network, old.image)
  if (!old.disk) throw new Error(limited ? 'This VM keeps its disk inside its container, so it cannot get another network limit. Undo the change, restart the runtime and export its data first.' : 'This VM keeps its disk inside its container and cannot be upgraded. Restore the original ADF_FIRECRACKER_IMAGE and export its data first.')
  if (await options.shared()) throw new Error('Another ADF runtime uses this VM. Stop it there before changing ' + (limited ? 'its network limit.' : 'ADF_FIRECRACKER_IMAGE.'))
  await checkVmImage(run)
  options.onBoot('Upgrading virtual machine')
  // Two monitors must never open one disk.
  if (old.status === 'running' || old.status === 'stopping') {
    const stopped = await stopVm(run, previous ? previousVm(name) : name)
    if (stopped.code) throw new Error('Could not stop the VM to upgrade it. ' + stopped.stderr)
  }
  if (!previous) {
    const renamed = await run(['rename', name, previousVm(name)])
    if (renamed.code) throw new Error('Could not upgrade the VM. ' + renamed.stderr)
    previous = old
    current = null
  }
  try {
    if (current && upToDate(current)) await resumeVm(run, name, current, options.network)
    else {
      await removeReplacement(run, name)
      await createVm(run, name, options, previous.disk)
      await readyVm(run, name, options.network)
    }
  } catch (error) {
    await restoreVm(run, name)
    if (limited) throw new Error(`The VM could not start with its new network limit. Its disk is kept. ${error instanceof Error ? error.message : error}`)
    throw new Error(`The new VM image could not boot this agent's disk. The previous VM and its disk are kept. To use them, set ADF_FIRECRACKER_IMAGE to ${previous.image}. ${error instanceof Error ? error.message : error}`)
  }
  const removed = await run(['rm', previousVm(name)])
  if (removed.code) console.warn('[Compute] Could not remove the replaced VM. The next start retries.', removed.stderr)
  return previous.spare || undefined
}

/** Remove the new supervisor of an unfinished upgrade, keeping the disk. */
async function removeReplacement(run: Run, name: string): Promise<void> {
  if (!await containerExists(run, name)) return
  await stopVm(run, name)
  const removed = await run(['rm', '-f', name], (vmStopSeconds + 15) * 1000)
  if (removed.code) throw new Error('Could not undo the VM upgrade. Its disk is kept. Retry the start. ' + removed.stderr)
}

/** Undo an upgrade. If this fails, the next start finds both and retries. */
async function restoreVm(run: Run, name: string): Promise<void> {
  await removeReplacement(run, name)
  const renamed = await run(['rename', previousVm(name), name])
  if (renamed.code) throw new Error('Could not undo the VM upgrade. Its disk is kept. Retry the start. ' + renamed.stderr)
}

export async function readyVm(run: Run, name: string, network: VmOptions['network']): Promise<void> {
  verifyVm(await inspectVm(run, name), network)
  const ready = await run(['exec', name, ...vmClient, 'ready'], 125_000)
  if (ready.code || ready.stdout.trim() !== 'ready') {
    throw new Error(`${vmMonitor()} guest unavailable. Check engine permissions, kernel and guest image. ${ready.stderr.slice(-300)}`)
  }
}

/** Interrupting `podman exec` leaves the client it started running in the
 * supervisor. The staging path is unique, so it finds that one process; the
 * guest stops when its connection closes. */
const STOP_VM_COPY = 'for p in /proc/[0-9]*; do tr "\\0" "\\n" <"$p/cmdline" 2>/dev/null | grep -qxF "$1/data" && kill -9 "${p#/proc/}"; done; rm -rf "$1"'

/** Podman cp sees only a disposable supervisor staging directory. The
 * guest never chooses a supervisor path. No archives are unpacked on host. */
export async function vmCopy(run: Run, name: string, host: string, guest: string, upload: boolean, signal?: AbortSignal): Promise<void> {
  const dir = '/tmp/adf-' + randomUUID()
  const file = dir + '/data'
  const checked = async (args: string[]) => {
    const result = await run(args, 120_000, signal)
    if (result.code) throw new Error('VM transfer failed. ' + result.stderr.slice(-300))
  }
  await checked(['exec', name, 'mkdir', '-m', '700', dir])
  let complete = false
  try {
    if (upload) await checked(['cp', host, name + ':' + file])
    await checked(['exec', name, ...vmClient, upload ? 'put' : 'get', file, guest])
    if (!upload) await checked(['cp', name + ':' + file, host])
    complete = true
  } finally {
    // Without the signal: an interrupted copy is cleaned up too.
    await run(['exec', name, ...(complete ? ['rm', '-rf', dir] : ['sh', '-c', STOP_VM_COPY, 'sh', dir])])
  }
}
