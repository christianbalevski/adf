import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type Run = (args: string[], timeout?: number) => Promise<{ code: number; stdout: string; stderr: string }>

export function environmentRecipe(image: string, packages: string[]) {
  const install = image.includes('alpine')
    ? ['apk', 'add', '--no-cache', ...packages]
    : ['sh', '-ec', 'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$@" && rm -rf /var/lib/apt/lists/*', 'sh', ...packages]
  const uv = ['sh', '-ec', 'wget -qO /tmp/adf-uv-install.sh https://astral.sh/uv/install.sh && sh /tmp/adf-uv-install.sh && rm /tmp/adf-uv-install.sh && ln -sf /root/.local/bin/uv /usr/local/bin/uv && ln -sf /root/.local/bin/uvx /usr/local/bin/uvx']
  return { install, uv }
}

/** Build from a pristine, immutable base. Never snapshot a live container:
 * even the shared MCP installation can already contain credentials. */
export class PodmanImages {
  private builds = new Map<string, Promise<string>>()

  async prepare(run: Run, base: string, recipe: ReturnType<typeof environmentRecipe>): Promise<string | undefined> {
    const inspect = async (image: string) => {
      const result = await run(['image', 'inspect', '--format', '{{.Id}}', image])
      const id = result.stdout.trim().replace(/^sha256:/, '')
      return result.code === 0 && /^[a-f0-9]{64}$/.test(id) ? id : undefined
    }
    const id = await inspect(base)
    if (!id) return
    const file = `FROM ${id}\nRUN ${JSON.stringify(recipe.install)}\nRUN ${JSON.stringify(recipe.uv)}\n`
    const tag = 'localhost/adf-environment:' + createHash('sha256').update(file).digest('hex')
    const pending = this.builds.get(tag)
    if (pending) return pending
    const build = async () => {
      const cached = await inspect(tag)
      if (cached) return cached
      const dir = await mkdtemp(join(tmpdir(), 'adf-image-'))
      try {
        await writeFile(join(dir, 'Containerfile'), file)
        const result = await run(['build', '--quiet', '--pull=never', '--tag', tag, dir], 720_000)
        if (result.code !== 0) throw new Error(result.stderr.slice(-500) || 'Podman build failed')
        const built = await inspect(tag)
        if (!built) throw new Error('Prepared image is missing')
        return built
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }
    const task = build().finally(() => this.builds.delete(tag))
    this.builds.set(tag, task)
    return task
  }
}
