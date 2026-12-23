import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { environmentRecipe, IMAGE_MAX_AGE_MS, PodmanImages } from '../../../src/main/services/podman-image'

it('builds only pristine base dependencies, coalesces shared and isolated requests and invalidates on recipe or base changes', async () => {
  const images = new PodmanImages()
  const tags = new Set<string>()
  let base = 'a'.repeat(64)
  let fail = true
  const builds: string[] = []
  const run = async (args: string[]) => {
    const last = args.at(-1)!
    if (args[0] === 'image') return { code: 0, stdout: last === 'base' ? base : tags.has(last) ? `${'d'.repeat(64)} ${Date.now()}` : '', stderr: '' }
    if (args[0] === 'images') return { code: 0, stdout: '[]', stderr: '' }
    expect(args.slice(0, 4)).toEqual(['build', '--quiet', '--no-cache', '--pull=never'])
    builds.push(last)
    expect(readdirSync(last)).toEqual(['Containerfile'])
    const text = readFileSync(join(last, 'Containerfile'), 'utf8')
    expect(text.split('\n').filter(Boolean)).toHaveLength(3)
    expect(text).toContain('FROM ' + base)
    expect(text).toContain('uv/install.sh')
    expect(text).not.toMatch(/workspace|adf-mcp|pip install/)
    if (fail) return { code: 1, stdout: '', stderr: 'build unavailable' }
    tags.add(args[args.indexOf('--tag') + 1])
    return { code: 0, stdout: '', stderr: '' }
  }
  const prepare = (pkg = 'git') => images.prepare(run, 'base', environmentRecipe('base', [pkg]))
  await expect(prepare()).rejects.toThrow('build unavailable')
  fail = false
  expect(await Promise.all([prepare(), prepare()])).toEqual(['d'.repeat(64), 'd'.repeat(64)])
  await prepare()
  expect(builds).toHaveLength(2)
  base = 'b'.repeat(64)
  await prepare()
  await prepare('git\nCOPY secret /')
  expect(tags.size).toBe(3)
  expect(builds.every(dir => !existsSync(dir))).toBe(true)
})

/** Podman's image store, as far as PodmanImages uses it. */
function imageStore() {
  const images = new Map<string, { tag?: string; labels: Record<string, string> }>()
  const inUse = new Set<string>()
  const state = { offline: false, builds: 0 }
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' })
  const failed = (stderr: string) => ({ code: 1, stdout: '', stderr })
  const run = async (args: string[]) => {
    const last = args.at(-1)!
    if (args[0] === 'build') {
      if (state.offline) return failed('Temporary failure resolving')
      const tag = args[args.indexOf('--tag') + 1]
      for (const image of images.values()) if (image.tag === tag) delete image.tag
      const [label, value] = args[args.indexOf('--label') + 1].split('=')
      images.set(String(++state.builds).padStart(64, '0'), { tag, labels: { [label]: value } })
      return ok()
    }
    if (args[0] === 'images') {
      return ok(JSON.stringify([...images].map(([Id, i]) => ({ Id, Labels: i.labels, ...(i.tag ? { Names: [i.tag] } : {}) }))))
    }
    if (args[1] === 'rm') {
      if (inUse.has(last)) return failed('image is in use by a container')
      images.delete(last)
      return ok()
    }
    if (last === 'base') return ok('a'.repeat(64))
    const found = [...images].find(([, i]) => i.tag === last)
    return found ? ok(`${found[0]} ${Object.values(found[1].labels)[0]}`) : failed('no such image')
  }
  const manager = new PodmanImages()
  const prepare = (fresh = false, pkg = 'git') => manager.prepare(run, 'base', environmentRecipe('base', [pkg]), fresh)
  return { images, inUse, state, prepare }
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

it('reinstalls packages for a rebuild and for an expired image, and removes only images no container uses', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const { images, inUse, state, prepare } = imageStore()
  const first = (await prepare())!
  expect(await prepare()).toBe(first)
  expect(state.builds).toBe(1)

  inUse.add(first)
  const second = (await prepare(true))!
  expect(second).not.toBe(first)
  expect([...images.keys()]).toEqual([first, second])

  // Another recipe's current image is still wanted. Its build collects the leftovers.
  inUse.clear()
  const other = (await prepare(false, 'curl'))!
  expect([...images.keys()]).toEqual([second, other])

  vi.setSystemTime(Date.now() + IMAGE_MAX_AGE_MS)
  const third = (await prepare())!
  expect(state.builds).toBe(4)
  expect([...images.keys()]).toEqual([third])
})

it('falls back to an expired image offline, but reports a failed rebuild', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const { state, prepare } = imageStore()
  const image = await prepare()
  vi.setSystemTime(Date.now() + IMAGE_MAX_AGE_MS)
  state.offline = true
  expect(await prepare()).toBe(image)
  await expect(prepare(true)).rejects.toThrow('Temporary failure')
})
