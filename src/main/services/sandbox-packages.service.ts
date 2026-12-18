import { join, dirname } from 'path'
import { existsSync, mkdirSync, readFileSync, writeFileSync, type Dirent } from 'fs'
import { access, readFile, readdir, stat } from 'fs/promises'
import { execFile } from 'child_process'
import { promisify } from 'util'
import type { CodeExecutionPackage } from '../../shared/types/adf-v02.types'
import { getUserDataPath } from '../utils/user-data-path'
import { assertNpmSpec } from '../utils/npm-spec'

const execFileAsync = promisify(execFile)
const IS_WIN = process.platform === 'win32'
const NPM_BIN = IS_WIN ? 'npm.cmd' : 'npm'

const MAX_PACKAGE_SIZE_MB = 50
const MAX_TOTAL_SIZE_MB = 200
const LOG_TAG = '[SandboxPackages]'

const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false)

interface PackageManifestEntry {
  name: string
  version: string
  installedAt: number
  size_mb: number
  /** Agent name that installed this package (if installed via npm_install tool). */
  installedBy?: string
}

interface PackagesManifest {
  packages: Record<string, PackageManifestEntry>
}

/**
 * Manages user-installed npm packages for the code execution sandbox.
 *
 * Packages are installed to ~/.adf-studio/sandbox-packages/ with a flat
 * shared node_modules. Config determines which packages each agent can import.
 * All packages must be pure JS — native addons are detected and rejected.
 */
export class SandboxPackagesService {
  private getBaseDir(): string {
    return join(getUserDataPath(), 'sandbox-packages')
  }

  private getManifestPath(): string {
    return join(this.getBaseDir(), 'sandbox-packages-manifest.json')
  }

  private loadManifest(): PackagesManifest {
    try {
      const path = this.getManifestPath()
      if (existsSync(path)) {
        return JSON.parse(readFileSync(path, 'utf-8'))
      }
    } catch { /* corrupted — start fresh */ }
    return { packages: {} }
  }

  private saveManifest(manifest: PackagesManifest): void {
    const baseDir = this.getBaseDir()
    if (!existsSync(baseDir)) mkdirSync(baseDir, { recursive: true })
    writeFileSync(this.getManifestPath(), JSON.stringify(manifest, null, 2), 'utf-8')
  }

  /** Ensure the base directory has a package.json for npm to work with. */
  private ensureBaseDir(): void {
    const baseDir = this.getBaseDir()
    if (!existsSync(baseDir)) mkdirSync(baseDir, { recursive: true })
    const pkgJsonPath = join(baseDir, 'package.json')
    if (!existsSync(pkgJsonPath)) {
      writeFileSync(pkgJsonPath, JSON.stringify({ name: 'sandbox-packages', private: true }, null, 2))
    }
  }

  /**
   * Install an npm package. Checks for native addons and size limits.
   * Returns the installed version and size.
   */
  async install(
    name: string,
    version?: string,
    onProgress?: (message: string) => void,
    agentName?: string
  ): Promise<{ name: string; version: string; size_mb: number; already_installed: boolean; scripts_skipped?: string[] }> {
    const manifest = this.loadManifest()
    const versionSpec = version ?? 'latest'
    // Validate before anything reaches npm: on Windows npm.cmd runs through
    // cmd.exe, so an unvalidated name like 'x & calc' was a host command.
    try {
      assertNpmSpec(name, versionSpec)
    } catch (err) {
      throw new InvalidPackageSpecError(err instanceof Error ? err.message : String(err))
    }

    // Check if already installed at a compatible version
    const existing = manifest.packages[name]
    if (existing && version && existing.version === version) {
      return { name, version: existing.version, size_mb: existing.size_mb, already_installed: true }
    }

    this.ensureBaseDir()
    const baseDir = this.getBaseDir()

    onProgress?.(`Installing ${name}@${versionSpec}...`)

    try {
      // --ignore-scripts: lifecycle scripts (preinstall/install/postinstall) of
      // the package and every dependency would otherwise run as the user, on
      // the host, outside any sandbox. Packages that need a build step are
      // rejected below instead.
      const { stdout, stderr } = await execFileAsync(
        NPM_BIN,
        ['install', '--save', '--ignore-scripts', '--no-audit', '--no-fund', `${name}@${versionSpec}`],
        {
          cwd: baseDir,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
          timeout: 120_000,
          shell: IS_WIN,
          windowsHide: true
        }
      )

      if (stderr && !stderr.includes('npm warn')) {
        console.warn(`${LOG_TAG} npm stderr for ${name}:`, stderr)
      }
      console.log(`${LOG_TAG} npm output:`, stdout.slice(0, 500))

      // Verify the package actually installed
      const pkgJsonPath = join(baseDir, 'node_modules', name, 'package.json')
      if (!existsSync(pkgJsonPath)) {
        throw new Error(`Package directory not found after install: ${pkgJsonPath}`)
      }

      // Read actual installed version
      let installedVersion = versionSpec
      try {
        const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf-8'))
        installedVersion = pkgJson.version ?? versionSpec
      } catch { /* use requested version */ }

      // Check for native addons
      const nativeCheck = await this.checkNativeAddons(join(baseDir, 'node_modules'), name)
      if (nativeCheck) {
        // Rollback: uninstall the package
        await this.npmUninstall(name)
        throw new NativeAddonError(
          `Package "${name}" requires native code and cannot run in the sandbox: ${nativeCheck}`
        )
      }

      // Scripts were not run. A preinstall/install script is a build or fetch
      // step the package depends on — installed without it, it would be
      // silently broken, so reject it with the reason. postinstall scripts are
      // overwhelmingly banners, telemetry and optional downloads; those are
      // reported but the package is kept.
      const scripts = await this.findInstallScripts(join(baseDir, 'node_modules'), name)
      const required = scripts.filter((s) => s.hook !== 'postinstall')
      if (required.length > 0) {
        await this.npmUninstall(name)
        const r = required[0]
        throw new InstallScriptError(
          `Package "${name}" needs its ${r.hook} script to work` +
          (r.pkg !== name ? ` (from dependency "${r.pkg}")` : '') +
          `: "${r.script}". Install scripts never run for sandbox packages — they would execute ` +
          'on the host outside the sandbox — so this package cannot be installed. Look for a pure-JS or WASM alternative.'
        )
      }
      const scriptsSkipped = scripts.map((s) => `${s.pkg}: ${s.hook} "${s.script}"`)
      if (scriptsSkipped.length > 0) {
        onProgress?.(`Skipped ${scriptsSkipped.length} postinstall script(s): ${scriptsSkipped.join('; ')}`)
      }

      // Check size limits
      const sizeMb = await this.getPackageSizeMb(join(baseDir, 'node_modules', name))
      if (sizeMb > MAX_PACKAGE_SIZE_MB) {
        await this.npmUninstall(name)
        throw new SizeLimitError(
          `Package "${name}" is ${sizeMb.toFixed(1)} MB, exceeding the ${MAX_PACKAGE_SIZE_MB} MB limit.`
        )
      }

      const totalSizeMb = await this.getTotalSizeMb()
      if (totalSizeMb > MAX_TOTAL_SIZE_MB) {
        await this.npmUninstall(name)
        throw new SizeLimitError(
          `Total sandbox packages size (${totalSizeMb.toFixed(1)} MB) would exceed the ${MAX_TOTAL_SIZE_MB} MB limit.`
        )
      }

      // Update manifest
      manifest.packages[name] = {
        name,
        version: installedVersion,
        installedAt: Date.now(),
        size_mb: Math.round(sizeMb * 10) / 10,
        ...(agentName ? { installedBy: agentName } : {})
      }
      this.saveManifest(manifest)

      onProgress?.(`Installed ${name}@${installedVersion}`)
      console.log(`${LOG_TAG} Installed ${name}@${installedVersion} (${sizeMb.toFixed(1)} MB)`)

      return {
        name,
        version: installedVersion,
        size_mb: Math.round(sizeMb * 10) / 10,
        already_installed: false,
        ...(scriptsSkipped.length > 0 ? { scripts_skipped: scriptsSkipped } : {})
      }
    } catch (error) {
      if (error instanceof NativeAddonError || error instanceof SizeLimitError || error instanceof InstallScriptError || error instanceof InvalidPackageSpecError) {
        throw error
      }
      throw new Error(`Failed to install ${name}@${versionSpec}: ${String(error)}`)
    }
  }

  /** Remove a package from the manifest. Does NOT delete from disk (other agents may use it). */
  uninstall(name: string): boolean {
    const manifest = this.loadManifest()
    if (!manifest.packages[name]) return false
    delete manifest.packages[name]
    this.saveManifest(manifest)
    console.log(`${LOG_TAG} Removed ${name} from manifest`)
    return true
  }

  /** Check if a package is installed (optionally at a specific version). */
  async isInstalled(name: string, version?: string): Promise<boolean> {
    const manifest = this.loadManifest()
    const entry = manifest.packages[name] ?? await this.reconcilePackageFromDisk(manifest, name)
    if (!entry) return false
    if (version && entry.version !== version) return false
    return true
  }

  /** Return packages from the list that are not installed. */
  async checkMissing(packages: CodeExecutionPackage[]): Promise<CodeExecutionPackage[]> {
    const manifest = this.loadManifest()
    const missing: CodeExecutionPackage[] = []
    for (const pkg of packages) {
      const entry = manifest.packages[pkg.name] ?? await this.reconcilePackageFromDisk(manifest, pkg.name)
      if (!entry || entry.version !== pkg.version) missing.push(pkg)
    }
    return missing
  }

  /** Base path for sandbox package installations. */
  getBasePath(): string {
    return this.getBaseDir()
  }

  /** List of all installed module names from the manifest. */
  getInstalledModules(): string[] {
    const manifest = this.loadManifest()
    return Object.keys(manifest.packages)
  }

  /** Return full manifest entries for UI display. */
  getInstalledPackages(): PackageManifestEntry[] {
    const manifest = this.loadManifest()
    return Object.values(manifest.packages)
  }

  /**
   * Recover manifest metadata from an installed package directory. This handles
   * older installs or manifest drift without forcing users to reinstall packages.
   */
  private async reconcilePackageFromDisk(manifest: PackagesManifest, name: string): Promise<PackageManifestEntry | null> {
    const pkgDir = join(this.getBaseDir(), 'node_modules', name)
    try {
      const pkgJson = JSON.parse(await readFile(join(pkgDir, 'package.json'), 'utf-8')) as { version?: string }
      const version = pkgJson.version
      if (!version) return null

      const sizeMb = await this.getPackageSizeMb(pkgDir)
      const entry: PackageManifestEntry = {
        name,
        version,
        installedAt: Date.now(),
        size_mb: Math.round(sizeMb * 10) / 10
      }
      manifest.packages[name] = entry
      // Saved from a fresh read: an install may have written it during the walk.
      const current = this.loadManifest()
      current.packages[name] = entry
      this.saveManifest(current)
      console.log(`${LOG_TAG} Reconciled ${name}@${version} from installed package directory`)
      return entry
    } catch {
      return null
    }
  }

  // ---------------------------------------------------------------------------
  // Native addon detection
  // ---------------------------------------------------------------------------

  /**
   * Scan the installed package and its dependencies for native addon indicators.
   * Returns a description of what was found, or null if clean.
   */
  private async checkNativeAddons(nodeModulesDir: string, packageName: string): Promise<string | null> {
    const pkgDir = join(nodeModulesDir, packageName)
    if (!await exists(pkgDir)) return null

    // Check the target package and all its nested node_modules
    return await this.scanDirForNativeAddons(pkgDir)
      ?? await this.scanDepsForNativeAddons(nodeModulesDir, packageName)
  }

  /** Scan a directory tree for native addon files. */
  private async scanDirForNativeAddons(dir: string): Promise<string | null> {
    // Check for binding.gyp in the package root
    if (await exists(join(dir, 'binding.gyp'))) {
      return `binding.gyp found in ${dir}`
    }

    // Check package.json for native-related scripts and deps
    const pkgJsonPath = join(dir, 'package.json')
    if (await exists(pkgJsonPath)) {
      try {
        const pkgJson = JSON.parse(await readFile(pkgJsonPath, 'utf-8'))

        // Check install/postinstall scripts for gyp-related commands
        const scripts = pkgJson.scripts ?? {}
        for (const scriptKey of ['install', 'postinstall', 'preinstall']) {
          const script = scripts[scriptKey]
          if (typeof script === 'string') {
            if (/node-gyp|prebuild-install|node-pre-gyp|cmake-js/i.test(script)) {
              return `Native build script in ${scriptKey}: "${script}"`
            }
          }
        }

        // Check for gypfile flag
        if (pkgJson.gypfile === true) {
          return `gypfile: true in ${pkgJsonPath}`
        }
      } catch { /* ignore parse errors */ }
    }

    // Prebuilt binaries (sharp, @resvg/resvg-js, onnxruntime-node ship .node
    // files, no build step). The sandbox host runs under --permission, which
    // refuses to load addons, so these would install and then fail on import.
    const binary = await this.findNodeBinary(dir, 0)
    if (binary) return `prebuilt native addon ${binary}`

    return null
  }

  /** First *.node file under `dir` (its own files only, not nested node_modules). */
  private async findNodeBinary(dir: string, depth: number): Promise<string | null> {
    if (depth > 6) return null
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return null
    }
    for (const e of entries) {
      if (e.isFile() && e.name.endsWith('.node')) return join(dir, e.name)
    }
    for (const e of entries) {
      if (e.isDirectory() && e.name !== 'node_modules') {
        const found = await this.findNodeBinary(join(dir, e.name), depth + 1)
        if (found) return found
      }
    }
    return null
  }

  /** Walk the whole (transitive) dependency tree and check each dependency for
   *  native addons. Direct dependencies alone missed natives one level down. */
  private async scanDepsForNativeAddons(nodeModulesDir: string, packageName: string): Promise<string | null> {
    for (const dep of await this.walkDependencyTree(nodeModulesDir, packageName)) {
      if (dep.name === packageName) continue
      const result = await this.scanDirForNativeAddons(dep.dir)
      if (result) return `Dependency "${dep.name}": ${result}`
    }
    return null
  }

  /**
   * The package and every installed dependency reachable from it, resolved the
   * way Node resolves them (nested node_modules first, then parents up to the
   * install root). Bounded so a pathological tree can't stall the install.
   * optionalDependencies are followed for the package itself only: deeper down
   * they are fallbacks the dependency copes without (pdfjs-dist ->
   * @napi-rs/canvas -> a platform .node binary), and the sandbox host can't
   * load a native addon anyway.
   */
  private async walkDependencyTree(nodeModulesDir: string, packageName: string): Promise<Array<{ name: string; dir: string }>> {
    const out: Array<{ name: string; dir: string }> = []
    const seen = new Set<string>()
    const rootDir = join(nodeModulesDir, packageName)
    if (!await exists(rootDir)) return out
    const queue: Array<{ name: string; dir: string; depth: number }> = [{ name: packageName, dir: rootDir, depth: 0 }]
    while (queue.length > 0 && out.length < 5000) {
      const cur = queue.shift()!
      if (seen.has(cur.dir)) continue
      seen.add(cur.dir)
      out.push({ name: cur.name, dir: cur.dir })
      let pkgJson: { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }
      try {
        pkgJson = JSON.parse(await readFile(join(cur.dir, 'package.json'), 'utf-8'))
      } catch {
        continue
      }
      const deps = Object.keys(
        cur.depth === 0 ? { ...pkgJson.dependencies, ...pkgJson.optionalDependencies } : { ...pkgJson.dependencies }
      )
      for (const depName of deps) {
        const depDir = await this.resolveDepDir(cur.dir, nodeModulesDir, depName)
        if (depDir && !seen.has(depDir)) queue.push({ name: depName, dir: depDir, depth: cur.depth + 1 })
      }
    }
    return out
  }

  /** Nearest node_modules/<dep> from `fromDir` up to the install root. */
  private async resolveDepDir(fromDir: string, nodeModulesDir: string, depName: string): Promise<string | null> {
    let dir = fromDir
    for (let i = 0; i < 64; i++) {
      const candidate = join(dir, 'node_modules', depName)
      if (await exists(join(candidate, 'package.json'))) return candidate
      if (dir === nodeModulesDir || !dir.startsWith(nodeModulesDir)) break
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    const top = join(nodeModulesDir, depName)
    return await exists(join(top, 'package.json')) ? top : null
  }

  /** Install-time lifecycle scripts declared anywhere in the package's tree.
   *  npm ran none of them (--ignore-scripts); the caller decides what that means. */
  private async findInstallScripts(
    nodeModulesDir: string,
    packageName: string
  ): Promise<Array<{ pkg: string; hook: 'preinstall' | 'install' | 'postinstall'; script: string }>> {
    const found: Array<{ pkg: string; hook: 'preinstall' | 'install' | 'postinstall'; script: string }> = []
    for (const dep of await this.walkDependencyTree(nodeModulesDir, packageName)) {
      try {
        const pkgJson = JSON.parse(await readFile(join(dep.dir, 'package.json'), 'utf-8'))
        const scripts = pkgJson.scripts ?? {}
        for (const hook of ['preinstall', 'install', 'postinstall'] as const) {
          if (typeof scripts[hook] === 'string' && scripts[hook].trim()) {
            found.push({ pkg: dep.name, hook, script: scripts[hook] })
          }
        }
      } catch { /* unreadable package.json — nothing to report */ }
    }
    return found
  }

  // ---------------------------------------------------------------------------
  // Size calculation
  // ---------------------------------------------------------------------------

  private async getPackageSizeMb(dir: string): Promise<number> {
    return await this.getDirSizeBytes(dir) / (1024 * 1024)
  }

  /** All of node_modules, dependencies included: the manifest's sizes cover each package's own directory only. */
  private async getTotalSizeMb(): Promise<number> {
    return await this.getDirSizeBytes(join(this.getBaseDir(), 'node_modules')) / (1024 * 1024)
  }

  /** Total size of the files under `dir`; a directory that can't be read counts as empty. */
  private async getDirSizeBytes(dir: string): Promise<number> {
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return 0
    }
    const files = await Promise.all(entries.filter(e => e.isFile()).map(e =>
      stat(join(dir, e.name)).then(s => s.size, () => 0)))
    let total = files.reduce((sum, size) => sum + size, 0)
    for (const e of entries) {
      if (e.isDirectory()) total += await this.getDirSizeBytes(join(dir, e.name))
    }
    return total
  }

  // ---------------------------------------------------------------------------
  // npm uninstall (used for rollback only)
  // ---------------------------------------------------------------------------

  private async npmUninstall(name: string): Promise<void> {
    try {
      await execFileAsync(
        NPM_BIN,
        ['uninstall', '--save', '--ignore-scripts', '--no-audit', '--no-fund', name],
        {
          cwd: this.getBaseDir(),
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
          timeout: 60_000,
          shell: IS_WIN,
          windowsHide: true
        }
      )
    } catch (err) {
      console.warn(`${LOG_TAG} npm uninstall rollback failed for ${name}:`, err)
    }
  }
}

/** Thrown when a package contains native addons. */
export class NativeAddonError extends Error {
  readonly code = 'native_addon'
  constructor(message: string) { super(message) }
}

/** Thrown when a package needs an install-time script (never run for sandbox packages). */
export class InstallScriptError extends Error {
  readonly code = 'install_script'
  constructor(message: string) { super(message) }
}

/** Thrown when a package name or version spec is not a plain npm spec. */
export class InvalidPackageSpecError extends Error {
  readonly code = 'invalid_package'
  constructor(message: string) { super(message) }
}

/** Thrown when a package exceeds size limits. */
export class SizeLimitError extends Error {
  readonly code = 'size_limit'
  constructor(message: string) { super(message) }
}
