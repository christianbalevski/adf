import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'
import { expectedPackages } from '../../scripts/verify-release.mjs'

// scripts/verify-release.mjs checks the packages release.yml attests. If a
// target is added, dropped or renamed, this fails until the script follows.

const root = join(__dirname, '../..')
const version = '1.2.3'
const packages = expectedPackages(version)

type Workflow = { jobs: { build: { strategy: { matrix: { include: { os: string; 'installer-paths': string }[] } } } } }
type Builder = {
  mac: { target: string[]; artifactName: string }
  win: { target: { target: string; arch: string[] }[] }
  linux: { target: { target: string; arch: string[] }[] }
}

const workflow = yaml.load(readFileSync(join(root, '.github/workflows/release.yml'), 'utf8')) as Workflow
const builder = yaml.load(readFileSync(join(root, 'electron-builder.yml'), 'utf8')) as Builder

// The attest step hashes exactly the matrix installer-paths globs.
const globs = workflow.jobs.build.strategy.matrix.include
  .flatMap((entry) => entry['installer-paths'].split('\n'))
  .map((line) => line.trim())
  .filter(Boolean)

function globToRegExp(glob: string): RegExp {
  const body = glob.replace(/^dist\//, '').replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${body}$`)
}

describe('release verification package list', () => {
  it('matches the packages release.yml checks and attests, one to one', () => {
    expect(globs.length).toBe(packages.length)
    for (const glob of globs) {
      const re = globToRegExp(glob)
      expect(packages.filter((p) => re.test(p)), glob).toHaveLength(1)
    }
    for (const p of packages) {
      expect(globs.filter((g) => globToRegExp(g).test(p)), p).toHaveLength(1)
    }
  })

  it('matches electron-builder.yml targets and artifact names', () => {
    // CI builds mac with --arm64 --universal.
    const mac = ['arm64', 'universal'].flatMap((arch) =>
      builder.mac.target.map((ext) =>
        builder.mac.artifactName.replace('${version}', version).replace('${arch}', arch).replace('${ext}', ext)))
    expect(packages).toEqual(expect.arrayContaining(mac))

    expect(builder.win.target).toEqual([{ target: 'nsis', arch: ['x64'] }])
    expect(builder.linux.target).toEqual([{ target: 'deb', arch: ['x64'] }, { target: 'AppImage', arch: ['x64'] }])

    // electron-builder defaults: "<productName> Setup <v>.exe" (GitHub turns
    // spaces into hyphens), "<package name>_<v>_amd64.deb", "<productName>-<v>.AppImage".
    const pkgName = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name: string }).name
    expect(packages).toEqual(expect.arrayContaining([
      `ADF-Studio-Setup-${version}.exe`,
      `${pkgName}_${version}_amd64.deb`,
      `ADF-Studio-${version}.AppImage`,
    ]))
    expect(packages).toHaveLength(mac.length + 3)
  })
})
