/**
 * In-memory stand-in for the podman CLI, for PodmanService lifecycle tests.
 * Install it with `installFakePodman(service)`: it replaces the service's
 * process boundary (findPodman, exec0), so no test ever runs the real podman.
 * Only the subcommands the lifecycle paths use are answered; anything else
 * fails loudly so a new code path cannot silently reach for a real binary.
 */

import type { PodmanService } from '../../../src/main/services/podman.service'

export interface FakeContainer {
  name: string
  running: boolean
  /** `shared` = adf-mcp, `agent` = per-agent isolated, `legacy` = no ADF labels. */
  kind: 'shared' | 'agent' | 'legacy'
  agentId?: string
  agentName?: string
  /** `HostConfig.Memory` in bytes; absent = no limit (podman reports 0). */
  memoryBytes?: number
  labels?: Record<string, string>
  imageId?: string
  /** Named volume holding a VM's disk. */
  disk?: string
  exitCode?: number
  /** What was written to its own disk. */
  files?: string[]
}

interface ExecResult { stdout: string; stderr: string; code: number; timedOut?: boolean }

const ok = (stdout = ''): ExecResult => ({ stdout, stderr: '', code: 0 })
const fail = (stderr: string): ExecResult => ({ stdout: '', stderr, code: 1 })

/** A podman size argument (`4096m`, or plain bytes) in bytes. */
const sizeBytes = (value: string): number =>
  value.endsWith('m') ? Number(value.slice(0, -1)) * 1024 * 1024 : Number(value)

export class FakePodman {
  vmMonitor = 'firecracker'
  appArmor = true
  readonly volumes = new Set<string>()
  /** Tags made by `podman commit`, with the disk and labels they hold. */
  readonly committed = new Map<string, { files: string[]; labels: Record<string, string> }>()
  /** Images whose guest never becomes ready. */
  readonly brokenImages = new Set<string>()
  readonly containers = new Map<string, FakeContainer>()
  readonly calls: string[][] = []
  /** What `podman info` lists as cgroup controllers; unset = `info` fails. */
  controllers?: string[]
  /** Make `podman update` exit non-zero. */
  failUpdate = false

  add(c: Partial<FakeContainer> & { name: string }): this {
    this.containers.set(c.name, {
      running: true,
      kind: c.name === 'adf-mcp' ? 'shared' : 'agent',
      ...c,
    })
    return this
  }

  /** Names passed to `podman stop`, in call order. */
  stopped(): string[] {
    return this.calls.filter((a) => a[0] === 'stop').map((a) => a[a.length - 1])
  }

  running(): string[] {
    return [...this.containers.values()].filter((c) => c.running).map((c) => c.name).sort()
  }

  private labels(c: FakeContainer): Record<string, string> {
    if (c.kind === 'legacy') return {}
    const labels: Record<string, string> = { 'io.adf.managed': 'true', 'io.adf.kind': c.kind }
    if (c.agentId) labels['io.adf.agent-id'] = c.agentId
    if (c.agentName) labels['io.adf.agent-name'] = c.agentName
    return { ...labels, ...c.labels }
  }

  exec0 = async (_bin: string, args: string[]): Promise<ExecResult> => {
    this.calls.push(args)
    const [cmd, ...rest] = args
    if (cmd === 'container' && rest[0] === 'exists') return this.containers.has(rest[1]) ? ok() : fail('')
    if (cmd === 'commit') {
      const c = this.containers.get(rest[0])
      if (!c || c.running) return fail('fake podman: commit needs a stopped container')
      this.committed.set(rest[1], { files: [...c.files ?? []], labels: this.labels(c) })
      return ok('sha256:' + 'c'.repeat(64))
    }
    if (cmd === 'image' && rest[0] === 'rm') return this.committed.delete(rest[1]) ? ok() : fail('image not known')
    if (cmd === 'images') return ok([...this.committed.keys()].some(tag => args.includes('reference=' + tag)) ? 'c'.repeat(12) : '')
    if (cmd === 'rename') {
      const c = this.containers.get(rest[0])
      if (!c || this.containers.has(rest[1])) return fail('rename failed')
      this.containers.delete(c.name)
      this.add({ ...c, name: rest[1] })
      return ok()
    }
    if (cmd === 'volume') {
      const volume = args[args.length - 1]
      if (rest[0] === 'create') return this.volumes.add(volume), ok(volume)
      if ([...this.containers.values()].some(c => c.disk === volume)) return fail(`volume ${volume} is being used`)
      return this.volumes.delete(volume) ? ok(volume) : fail('no such volume')
    }
    if (cmd === 'rm') return this.containers.delete(args[args.length - 1]) ? ok() : fail('not found')
    if (cmd === 'ps') {
      return ok(JSON.stringify([...this.containers.values()].map((c) => ({
        Id: `${c.name}-id`,
        Names: [c.name],
        State: c.running ? 'running' : 'exited',
        Status: c.running ? 'Up 1 hour' : 'Exited (0)',
        Image: 'adf-test-image',
        Created: 1_753_084_800,
        Labels: this.labels(c),
      }))))
    }
    if (cmd === 'stop' || cmd === 'start') {
      const c = this.containers.get(rest[rest.length - 1])
      if (!c) return fail(`no such container ${rest[rest.length - 1]}`)
      c.running = cmd === 'start'
      return ok(c.name)
    }
    if (cmd === 'inspect' || (cmd === 'container' && rest[0] === 'inspect')) {
      const name = cmd === 'inspect' ? rest[0] : rest[1]
      const format = args[args.indexOf('--format') + 1] ?? ''
      const c = this.containers.get(name)
      if (!c) return fail(`no such container ${name}`)
      if (format.includes('io.adf.backend')) {
        const labels = this.labels(c)
        return ok([c.running ? 'running' : 'exited', c.imageId, labels['io.adf.backend'] + ' ' + labels['io.adf.network'], c.disk ?? '', labels['io.adf.spare'] ?? '', labels['io.adf.network-rule'] ?? ''].join('|'))
      }
      if (format.includes('State.ExitCode')) return ok(String(c.exitCode ?? 0))
      if (format.includes('io.adf.network-rule')) return ok([c.running, this.labels(c)['io.adf.network-rule'] ?? '', this.labels(c)['io.adf.spare'] ?? ''].join('|'))
      if (format.includes('State.Running')) return ok(String(c.running))
      if (format.includes('HostConfig.Memory')) return ok(String(c.memoryBytes ?? 0))
      if (format.includes('io.adf.managed')) return ok(this.labels(c)['io.adf.managed'] ?? '')
      if (format.includes('json .Config.Labels')) return ok(JSON.stringify(this.labels(c)))
      // Peer-isolation label probe: unlabeled → applyPeerFirewall skips.
      return ok('')
    }
    if (cmd === 'info' && args[2] === '{{.Host.Security.AppArmorEnabled}}') return ok(String(this.appArmor))
    if (cmd === 'info' && args[2] === '{{.Host.CgroupControllers}}' && this.controllers) return ok(`[${this.controllers.join(' ')}]`)
    if (cmd === 'image' && rest[0] === 'inspect' && args.some(a => a.includes('io.adf.vmm'))) return ok(this.vmMonitor + ' volume')
    if (cmd === 'image' && rest[0] === 'exists') return ok()
    if (cmd === 'run') {
      const name = args[args.indexOf('--name') + 1]
      const memory = args.indexOf('--memory')
      const labels = Object.fromEntries(args.flatMap((a, i) => a === '--label' ? [args[i + 1].split('=')] : []))
      const disk = args.find(a => a.startsWith('--mount=type=volume'))?.match(/source=([^,]+)/)?.[1]
      if (disk && [...this.containers.values()].some(c => c.running && c.disk === disk)) return fail('fake podman: two VMs on one disk')
      const from = [...this.committed].find(([tag]) => args.includes(tag))?.[1]
      this.add({ name, labels: { ...from?.labels, ...labels }, files: [...from?.files ?? []], disk, imageId: args[args.length - 1], memoryBytes: memory < 0 ? undefined : sizeBytes(args[memory + 1]) })
      return ok(`${name}-id`)
    }
    if (cmd === 'update') {
      if (this.failUpdate) return fail('fake podman: update failed')
      const c = this.containers.get(args[args.length - 1])
      if (!c) return fail(`no such container ${args[args.length - 1]}`)
      c.memoryBytes = sizeBytes(args[args.indexOf('--memory') + 1])
      return ok(c.name)
    }
    if (cmd === 'machine' && rest[0] === 'list') return ok('true')
    if (cmd === 'exec') {
      const name = rest[0] === '-w' ? rest[2] : rest[0] === '-d' ? rest[1] : rest[0]
      if (args.includes('/opt/adf/vm.py') && this.containers.get(name)?.running) {
        if (args.at(-1) === 'ready') return this.brokenImages.has(this.containers.get(name)!.imageId!) ? fail('no guest') : ok('ready')
        if (args.at(-1) === 'idle') return ok('idle')
      }
      return this.containers.get(name)?.running ? ok('') : fail(`container state improper: ${name} is not running`)
    }
    return fail(`fake podman: unsupported command: ${args.join(' ')}`)
  }
}

/** Point a PodmanService at a FakePodman (process boundary only). */
export function installFakePodman(service: PodmanService, fake: FakePodman = new FakePodman()): FakePodman {
  ;(service as unknown as { findPodman: () => Promise<string> }).findPodman = async () => '/fake/podman'
  ;(service as unknown as { exec0: FakePodman['exec0'] }).exec0 = fake.exec0
  return fake
}
