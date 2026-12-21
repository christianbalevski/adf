import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { environmentRecipe, PodmanImages } from '../../../src/main/services/podman-image'

it('builds only pristine base dependencies, coalesces shared and isolated requests and invalidates on recipe or base changes', async () => {
  const images = new PodmanImages()
  const tags = new Set<string>()
  let base = 'a'.repeat(64)
  let fail = true
  const builds: string[] = []
  const run = async (args: string[]) => {
    const last = args.at(-1)!
    if (args[0] === 'image') return { code: 0, stdout: last === 'base' ? base : tags.has(last) ? 'd'.repeat(64) : '', stderr: '' }
    expect(args.slice(0, 4)).toEqual(['build', '--quiet', '--pull=never', '--tag'])
    builds.push(last)
    expect(readdirSync(last)).toEqual(['Containerfile'])
    const text = readFileSync(join(last, 'Containerfile'), 'utf8')
    expect(text.split('\n').filter(Boolean)).toHaveLength(3)
    expect(text).toContain('FROM ' + base)
    expect(text).toContain('uv/install.sh')
    expect(text).not.toMatch(/workspace|adf-mcp|pip install/)
    if (fail) return { code: 1, stdout: '', stderr: 'build unavailable' }
    tags.add(args[4])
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
