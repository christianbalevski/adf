import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CARRIED_DISKS } from './container-network'

type Run = (args: string[], timeout?: number) => Promise<{ code: number; stdout: string; stderr: string }>

/** Marks ADF's own images and records when their packages were installed. */
const BUILT_AT_LABEL = 'io.adf.environment-built-at'

/** Older images are rebuilt before a new container uses them, so browser and
 *  system packages keep receiving updates. */
export const IMAGE_MAX_AGE_MS = 7 * 24 * 60 * 60_000

export function environmentRecipe(image: string, packages: string[]) {
  const install = image.includes('alpine')
    ? ['apk', 'add', '--no-cache', ...packages]
    : ['sh', '-ec', 'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$@" && rm -rf /var/lib/apt/lists/*', 'sh', ...packages]
  const uv = ['sh', '-ec', 'wget -qO /tmp/adf-uv-install.sh https://astral.sh/uv/install.sh && sh /tmp/adf-uv-install.sh && rm /tmp/adf-uv-install.sh && ln -sf /root/.local/bin/uv /usr/local/bin/uv && ln -sf /root/.local/bin/uvx /usr/local/bin/uvx']
  return { install, uv }
}

const imageId = (value: unknown): string | undefined => {
  const id = String(value ?? '').trim().replace(/^sha256:/, '')
  return /^[a-f0-9]{64}$/.test(id) ? id : undefined
}

const expired = (builtAt: unknown): boolean => !(Date.now() - Number(builtAt || NaN) < IMAGE_MAX_AGE_MS)

/** Build from a pristine, immutable base. Never snapshot a live container:
 * even the shared MCP installation can already contain credentials. */
export class PodmanImages {
  private builds = new Map<string, Promise<string>>()

  /** The image for this recipe, reused until it expires. `fresh` (a rebuild)
   * always reinstalls the packages. */
  async prepare(run: Run, base: string, recipe: ReturnType<typeof environmentRecipe>, fresh = false): Promise<string | undefined> {
    const baseResult = await run(['image', 'inspect', '--format', '{{.Id}}', base])
    const id = baseResult.code === 0 ? imageId(baseResult.stdout) : undefined
    if (!id) return
    const file = `FROM ${id}\nRUN ${JSON.stringify(recipe.install)}\nRUN ${JSON.stringify(recipe.uv)}\n`
    const tag = 'localhost/adf-environment:' + createHash('sha256').update(file).digest('hex')
    const cached = await this.inspect(run, tag)
    if (cached && !fresh && !expired(cached.builtAt)) return cached.id
    let task = this.builds.get(tag)
    if (!task) {
      task = this.build(run, file, tag).finally(() => this.builds.delete(tag))
      this.builds.set(tag, task)
    }
    try {
      return await task
    } catch (err) {
      // Offline, an expired image still beats no container. A rebuild asked
      // for new packages, so it reports the failure instead.
      if (!cached || fresh) throw err
      console.warn('[Compute] Could not refresh the environment image, using the previous one:', err instanceof Error ? err.message : err)
      return cached.id
    }
  }

  private async inspect(run: Run, tag: string): Promise<{ id: string; builtAt?: string } | undefined> {
    const result = await run(['image', 'inspect', '--format', `{{.Id}} {{index .Labels "${BUILT_AT_LABEL}"}}`, tag])
    const [rawId, builtAt] = result.stdout.trim().split(' ')
    const id = result.code === 0 ? imageId(rawId) : undefined
    return id ? { id, builtAt } : undefined
  }

  private async build(run: Run, file: string, tag: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'adf-image-'))
    try {
      await writeFile(join(dir, 'Containerfile'), file)
      // --no-cache: the layer cache would hand back the old packages.
      const result = await run(['build', '--quiet', '--no-cache', '--pull=never', '--label', `${BUILT_AT_LABEL}=${Date.now()}`, '--tag', tag, dir], 720_000)
      if (result.code !== 0) throw new Error(result.stderr.slice(-4096) || 'Podman build failed')
      const built = await this.inspect(run, tag)
      if (!built) throw new Error('Prepared image is missing')
      await this.removeUnused(run, built.id).catch(err => {
        console.warn('[Compute] Could not remove old environment images:', err instanceof Error ? err.message : err)
      })
      return built.id
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  /** Remove ADF images nothing will start from again: replaced by a newer
   * build or expired. Podman refuses to remove one a container still uses. */
  private async removeUnused(run: Run, current: string): Promise<void> {
    const result = await run(['images', '--filter', `label=${BUILT_AT_LABEL}`, '--format', 'json'])
    if (result.code !== 0 || !result.stdout.trim()) return
    const rows: unknown = JSON.parse(result.stdout)
    if (!Array.isArray(rows)) return
    for (const row of rows as { Id?: string; Names?: string[] | null; Labels?: Record<string, string> | null }[]) {
      const id = imageId(row.Id)
      // An agent's disk is made from such an image and has its label.
      if (row.Names?.some(name => name.startsWith(CARRIED_DISKS))) continue
      const builtAt = row.Labels?.[BUILT_AT_LABEL]
      if (!id || id === current || builtAt === undefined) continue
      if (!row.Names?.length || expired(builtAt)) await run(['image', 'rm', id])
    }
  }
}
