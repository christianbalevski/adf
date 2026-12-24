import { describe, it, expect } from 'vitest'
import {
  buildEnvSchemaFromKeys,
  resolveMcpEnvVars,
  resolveMcpRequestHeaders,
  resolveMcpSpawnConfig,
  startsPackageRunner
} from '../../../src/main/services/mcp-spawn-utils'
import { buildMcpServerConfigFromRegistration, isSensitiveMcpHeader } from '../../../src/shared/utils/mcp-config'
import type { McpServerConfig, McpInstalledPackage } from '../../../src/shared/types/adf-v02.types'

// Minimal mock of PackageResolver
function mockNpmResolver(installedPackages: Record<string, McpInstalledPackage> = {}) {
  return {
    getInstalled: (pkg: string) => installedPackages[pkg],
    listInstalled: () => Object.values(installedPackages)
  } as any
}

function mockUvxResolver(installedPackages: Record<string, McpInstalledPackage> = {}) {
  return {
    getInstalled: (pkg: string) => installedPackages[pkg]
  }
}

// On win32 bare npx/uvx fallbacks are resolved to their real on-PATH file
// (e.g. C:\...\npx.cmd) to pin the binary and enable post-close tree cleanup.
const npxCommand = /(^|[\\/])npx(\.cmd|\.exe|\.bat|\.com)?$/i
const uvxCommand = /(^|[\\/])uvx(\.cmd|\.exe|\.bat|\.com)?$/i

it('recognises a package runner, also behind a shell', () => {
  for (const [command, ...args] of [['npx', '-y', 'x'], ['C:\\Program Files\\nodejs\\npx.cmd', 'x'], ['/usr/bin/uvx', 'x'], ['uv', 'tool', 'run', 'x'], ['bunx', 'x'],
    ['cmd', '/c', 'npx', '-y', 'x'], ['cmd.exe', '/d', '/s', '/c', 'npx -y x'], ['cmd', '/c', 'C:\\Program Files\\nodejs\\npx.cmd', 'x'], ['sh', '-c', 'npx -y x']]) {
    expect(startsPackageRunner(command, args), [command, ...args].join(' ')).toBe(true)
  }
  for (const [command, ...args] of [['node', 'npx.js'], ['cmd', '/c', 'node', 'npx'], ['python', '-m', 'x'], ['cmd']]) expect(startsPackageRunner(command, args), command).toBe(false)
})

describe('resolveMcpSpawnConfig', () => {
  describe('npm packages', () => {
    it('resolves managed npm package to node + entry point', () => {
      const serverCfg: McpServerConfig = {
        name: 'test-server',
        transport: 'stdio',
        npm_package: '@scope/server',
        args: []
      }
      const installed: McpInstalledPackage = {
        package: '@scope/server',
        version: '1.0.0',
        command: '/path/to/entry.js',
        installPath: '/path/to/install',
        installedAt: Date.now()
      }
      const result = resolveMcpSpawnConfig(serverCfg, {
        npmResolver: mockNpmResolver({ '@scope/server': installed })
      })
      expect(result.command).toBe('node')
      expect(result.args).toEqual(['/path/to/entry.js'])
    })

    it('falls back to npx for unmanaged npm package', () => {
      const serverCfg: McpServerConfig = {
        name: 'test-server',
        transport: 'stdio',
        npm_package: '@scope/server',
        args: []
      }
      const result = resolveMcpSpawnConfig(serverCfg, {
        npmResolver: mockNpmResolver()
      })
      expect(result.command).toMatch(npxCommand)
      expect(result.args).toEqual(['-y', '@scope/server'])
    })

    it('strips npx prefix args from user args', () => {
      const serverCfg: McpServerConfig = {
        name: 'test-server',
        transport: 'stdio',
        npm_package: 'my-server',
        args: ['-y', 'my-server', '--port', '3000']
      }
      const result = resolveMcpSpawnConfig(serverCfg, {
        npmResolver: mockNpmResolver()
      })
      expect(result.command).toMatch(npxCommand)
      expect(result.args).toEqual(['-y', 'my-server', '--port', '3000'])
    })

    it('strips entry point from args for managed packages', () => {
      const installed: McpInstalledPackage = {
        package: 'my-server',
        version: '1.0.0',
        command: '/managed/entry.js',
        installPath: '/managed',
        installedAt: Date.now()
      }
      const serverCfg: McpServerConfig = {
        name: 'test-server',
        transport: 'stdio',
        npm_package: 'my-server',
        args: ['/managed/entry.js', '--port', '3000']
      }
      const result = resolveMcpSpawnConfig(serverCfg, {
        npmResolver: mockNpmResolver({ 'my-server': installed })
      })
      expect(result.command).toBe('node')
      expect(result.args).toEqual(['/managed/entry.js', '--port', '3000'])
    })

    it('preserves existing command for npm packages that already have one', () => {
      const serverCfg: McpServerConfig = {
        name: 'test-server',
        transport: 'stdio',
        npm_package: 'my-server',
        command: 'custom-runner',
        args: ['--flag']
      }
      const result = resolveMcpSpawnConfig(serverCfg, {
        npmResolver: mockNpmResolver()
      })
      expect(result.command).toBe('custom-runner')
    })
  })

  describe('uvx packages', () => {
    it('resolves managed uvx package to direct entry point', () => {
      const installed: McpInstalledPackage = {
        package: 'browser-use-mcp-server',
        version: '0.3.0',
        command: '/home/user/.local/bin/browser-use-mcp-server',
        installPath: '',
        installedAt: Date.now(),
        runtime: 'uvx'
      }
      const serverCfg: McpServerConfig = {
        name: 'browser-use',
        transport: 'stdio',
        pypi_package: 'browser-use-mcp-server',
        source: 'uvx:browser-use-mcp-server@0.3.0'
      }
      const result = resolveMcpSpawnConfig(serverCfg, {
        npmResolver: mockNpmResolver(),
        uvxResolver: mockUvxResolver({ 'browser-use-mcp-server': installed })
      })
      expect(result.command).toBe('/home/user/.local/bin/browser-use-mcp-server')
      expect(result.args).toEqual([])
    })

    it('falls back to uv tool run when uvBinPath is provided', () => {
      const serverCfg: McpServerConfig = {
        name: 'browser-use',
        transport: 'stdio',
        pypi_package: 'browser-use-mcp-server',
        source: 'uvx:browser-use-mcp-server'
      }
      const result = resolveMcpSpawnConfig(serverCfg, {
        npmResolver: mockNpmResolver(),
        uvxResolver: mockUvxResolver(),
        uvBinPath: '/usr/local/bin/uv'
      })
      expect(result.command).toBe('/usr/local/bin/uv')
      expect(result.args).toEqual(['tool', 'run', 'browser-use-mcp-server'])
    })

    it('falls back to bare uvx when no resolver or uvBinPath', () => {
      const serverCfg: McpServerConfig = {
        name: 'browser-use',
        transport: 'stdio',
        pypi_package: 'browser-use-mcp-server'
      }
      const result = resolveMcpSpawnConfig(serverCfg, {
        npmResolver: mockNpmResolver()
      })
      expect(result.command).toMatch(uvxCommand)
      expect(result.args).toEqual(['browser-use-mcp-server'])
    })

    it('passes user args through for uvx packages', () => {
      const serverCfg: McpServerConfig = {
        name: 'browser-use',
        transport: 'stdio',
        pypi_package: 'browser-use-mcp-server',
        args: ['--headless']
      }
      const result = resolveMcpSpawnConfig(serverCfg, {
        npmResolver: mockNpmResolver()
      })
      expect(result.command).toMatch(uvxCommand)
      expect(result.args).toEqual(['browser-use-mcp-server', '--headless'])
    })
  })

  describe('pip packages', () => {
    it('throws for pip: source prefix', () => {
      const serverCfg: McpServerConfig = {
        name: 'test-server',
        transport: 'stdio',
        source: 'pip:some-server'
      }
      expect(() =>
        resolveMcpSpawnConfig(serverCfg, { npmResolver: mockNpmResolver() })
      ).toThrow('pip: source not yet supported')
    })
  })

  describe('command: "uvx" (Claude Desktop import)', () => {
    it('rewrites uvx command to uv tool run when uvBinPath is provided', () => {
      const serverCfg: McpServerConfig = {
        name: 'alpaca',
        transport: 'stdio',
        command: 'uvx',
        args: ['alpaca-mcp-server', 'serve']
      }
      const result = resolveMcpSpawnConfig(serverCfg, {
        npmResolver: mockNpmResolver(),
        uvBinPath: '/home/user/.adf-studio/mcp-bin/uv'
      })
      expect(result.command).toBe('/home/user/.adf-studio/mcp-bin/uv')
      expect(result.args).toEqual(['tool', 'run', 'alpaca-mcp-server', 'serve'])
    })

    it('keeps bare uvx command when no uvBinPath (will fail at spawn)', () => {
      const serverCfg: McpServerConfig = {
        name: 'alpaca',
        transport: 'stdio',
        command: 'uvx',
        args: ['alpaca-mcp-server', 'serve']
      }
      const result = resolveMcpSpawnConfig(serverCfg, {
        npmResolver: mockNpmResolver()
      })
      expect(result.command).toMatch(uvxCommand)
      expect(result.args).toEqual(['alpaca-mcp-server', 'serve'])
    })

    it('prefers a managed uvx install over the uvx shim', () => {
      const installed: McpInstalledPackage = {
        package: 'alpaca-mcp-server',
        version: '1.0.0',
        command: '/home/user/.local/bin/alpaca-mcp-server',
        installPath: '',
        installedAt: Date.now(),
        runtime: 'uvx'
      }
      const serverCfg: McpServerConfig = {
        name: 'alpaca',
        transport: 'stdio',
        command: 'uvx',
        args: ['alpaca-mcp-server', 'serve']
      }
      const result = resolveMcpSpawnConfig(serverCfg, {
        npmResolver: mockNpmResolver(),
        uvxResolver: mockUvxResolver({ 'alpaca-mcp-server': installed }),
        uvBinPath: '/usr/local/bin/uv'
      })
      expect(result.command).toBe('/home/user/.local/bin/alpaca-mcp-server')
      expect(result.args).toEqual(['serve'])
    })

    it('does not treat a --from flag value as the package to run (passthrough)', () => {
      const installed: McpInstalledPackage = {
        package: 'alpaca-mcp-server',
        version: '1.0.0',
        command: '/home/user/.local/bin/alpaca-mcp-server',
        installPath: '',
        installedAt: Date.now(),
        runtime: 'uvx'
      }
      const serverCfg: McpServerConfig = {
        name: 'alpaca',
        transport: 'stdio',
        command: 'uvx',
        args: ['--from', 'alpaca-mcp-server', 'alpaca-cli']
      }
      const result = resolveMcpSpawnConfig(serverCfg, {
        npmResolver: mockNpmResolver(),
        uvxResolver: mockUvxResolver({ 'alpaca-mcp-server': installed }),
        uvBinPath: '/usr/local/bin/uv'
      })
      // Managed fast path skipped — falls through to uv tool run passthrough
      expect(result.command).toBe('/usr/local/bin/uv')
      expect(result.args).toEqual(['tool', 'run', '--from', 'alpaca-mcp-server', 'alpaca-cli'])
    })

    it('skips "uv tool run" fallback commands when preferring managed installs', () => {
      const installed: McpInstalledPackage = {
        package: 'alpaca-mcp-server',
        version: '1.0.0',
        command: '/usr/local/bin/uv tool run alpaca-mcp-server',
        installPath: '',
        installedAt: Date.now(),
        runtime: 'uvx'
      }
      const serverCfg: McpServerConfig = {
        name: 'alpaca',
        transport: 'stdio',
        command: 'uvx',
        args: ['alpaca-mcp-server']
      }
      const result = resolveMcpSpawnConfig(serverCfg, {
        npmResolver: mockNpmResolver(),
        uvxResolver: mockUvxResolver({ 'alpaca-mcp-server': installed }),
        uvBinPath: '/usr/local/bin/uv'
      })
      expect(result.command).toBe('/usr/local/bin/uv')
      expect(result.args).toEqual(['tool', 'run', 'alpaca-mcp-server'])
    })
  })

  describe('command: "npx" (Claude Desktop import)', () => {
    it('prefers a managed npm install over the npx shim', () => {
      const installed: McpInstalledPackage = {
        package: '@scope/server',
        version: '1.0.0',
        command: '/managed/entry.js',
        installPath: '/managed',
        installedAt: Date.now()
      }
      const serverCfg: McpServerConfig = {
        name: 'imported',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@scope/server@1.2.3', '--port', '3000']
      }
      const result = resolveMcpSpawnConfig(serverCfg, {
        npmResolver: mockNpmResolver({ '@scope/server': installed })
      })
      expect(result.command).toBe('node')
      expect(result.args).toEqual(['/managed/entry.js', '--port', '3000'])
    })

    it('does not treat a -p flag value as the package to run (passthrough)', () => {
      const installed: McpInstalledPackage = {
        package: '@scope/server',
        version: '1.0.0',
        command: '/managed/entry.js',
        installPath: '/managed',
        installedAt: Date.now()
      }
      const serverCfg: McpServerConfig = {
        name: 'imported',
        transport: 'stdio',
        command: 'npx',
        // First non-dash token is the VALUE of -p, not the binary to run —
        // rewriting via the managed install would run the wrong binary.
        args: ['-y', '-p', '@scope/server', 'some-cli']
      }
      const result = resolveMcpSpawnConfig(serverCfg, {
        npmResolver: mockNpmResolver({ '@scope/server': installed })
      })
      expect(result.command).toMatch(npxCommand)
      expect(result.args).toEqual(['-y', '-p', '@scope/server', 'some-cli'])
    })

    it('does not treat the command after an equals-form flag as the package (passthrough)', () => {
      const installed: McpInstalledPackage = {
        package: 'some-cli',
        version: '1.0.0',
        command: '/managed/entry.js',
        installPath: '/managed',
        installedAt: Date.now()
      }
      const serverCfg: McpServerConfig = {
        name: 'imported',
        transport: 'stdio',
        command: 'npx',
        // With --package=<pkg>, the first non-dash token is the COMMAND to
        // run from that package, not a package spec — treating it as one
        // would rewrite to an unrelated managed install.
        args: ['--package=@scope/server', 'some-cli']
      }
      const result = resolveMcpSpawnConfig(serverCfg, {
        npmResolver: mockNpmResolver({ 'some-cli': installed })
      })
      expect(result.command).toMatch(npxCommand)
      expect(result.args).toEqual(['--package=@scope/server', 'some-cli'])
    })

    it('falls back to npx when no managed install exists', () => {
      const serverCfg: McpServerConfig = {
        name: 'imported',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'some-server']
      }
      const result = resolveMcpSpawnConfig(serverCfg, {
        npmResolver: mockNpmResolver()
      })
      expect(result.command).toMatch(npxCommand)
      expect(result.args).toEqual(['-y', 'some-server'])
    })
  })

  describe('custom servers', () => {
    it('returns custom command and args as-is', () => {
      const serverCfg: McpServerConfig = {
        name: 'custom-server',
        transport: 'stdio',
        command: '/usr/bin/my-server',
        args: ['--config', '/path/to/config']
      }
      const result = resolveMcpSpawnConfig(serverCfg, {
        npmResolver: mockNpmResolver()
      })
      expect(result.command).toBe('/usr/bin/my-server')
      expect(result.args).toEqual(['--config', '/path/to/config'])
    })

    it('returns undefined command when nothing is specified', () => {
      const serverCfg: McpServerConfig = {
        name: 'empty-server',
        transport: 'stdio'
      }
      const result = resolveMcpSpawnConfig(serverCfg, {
        npmResolver: mockNpmResolver()
      })
      expect(result.command).toBeUndefined()
    })
  })
})

describe('resolveMcpEnvVars', () => {
  it('resolves env vars under the server name, not the npm package', () => {
    const serverCfg: McpServerConfig = {
      name: 'test',
      transport: 'stdio',
      npm_package: 'my-server',
      env_keys: ['API_KEY', 'SECRET']
    }
    const getDecrypted = (key: string) => {
      if (key === 'mcp:test:API_KEY') return 'key123'
      if (key === 'mcp:test:SECRET') return 'secret456'
      if (key.startsWith('mcp:my-server:')) return 'package-keyed'
      return null
    }
    const result = resolveMcpEnvVars(serverCfg, getDecrypted)
    expect(result).toEqual({ API_KEY: 'key123', SECRET: 'secret456' })
  })

  it('resolves env vars under the server name, not the pypi package', () => {
    const serverCfg: McpServerConfig = {
      name: 'test',
      transport: 'stdio',
      pypi_package: 'python-server',
      env_keys: ['TOKEN']
    }
    const getDecrypted = (key: string) => {
      if (key === 'mcp:test:TOKEN') return 'tok789'
      if (key === 'mcp:python-server:TOKEN') return 'package-keyed'
      return null
    }
    const result = resolveMcpEnvVars(serverCfg, getDecrypted)
    expect(result).toEqual({ TOKEN: 'tok789' })
  })

  it('returns empty when no env_keys', () => {
    const serverCfg: McpServerConfig = {
      name: 'test',
      transport: 'stdio',
      npm_package: 'my-server'
    }
    const result = resolveMcpEnvVars(serverCfg, () => null)
    expect(result).toEqual({})
  })

  it('uses the server name when there is no package', () => {
    const serverCfg: McpServerConfig = {
      name: 'test',
      transport: 'stdio',
      env_keys: ['KEY']
    }
    const result = resolveMcpEnvVars(serverCfg, (k) => k === 'mcp:test:KEY' ? 'value' : null)
    expect(result).toEqual({ KEY: 'value' })
  })

  it('skips keys with null values', () => {
    const serverCfg: McpServerConfig = {
      name: 'test',
      transport: 'stdio',
      npm_package: 'server',
      env_keys: ['FOUND', 'MISSING']
    }
    const getDecrypted = (key: string) => key.includes('FOUND') ? 'value' : null
    const result = resolveMcpEnvVars(serverCfg, getDecrypted)
    expect(result).toEqual({ FOUND: 'value' })
  })
})

describe('HTTP MCP helpers', () => {
  it('builds request headers from static headers, bearer env, and header env mappings', () => {
    const serverCfg: McpServerConfig = {
      name: 'remote',
      transport: 'http',
      url: 'https://mcp.example.com/mcp',
      headers: { 'X-Static': 'static' },
      bearer_token_env_var: 'MCP_TOKEN',
      header_env: [{ header: 'X-API-Key', env: 'API_KEY' }],
      env: {
        MCP_TOKEN: 'tok',
        API_KEY: 'key'
      }
    }

    expect(resolveMcpRequestHeaders(serverCfg)).toEqual({
      'X-Static': 'static',
      Authorization: 'Bearer tok',
      'X-API-Key': 'key'
    })
  })

  it('builds app-scoped env schema entries with credential refs', () => {
    const serverCfg: McpServerConfig = {
      name: 'github',
      transport: 'stdio',
      npm_package: '@modelcontextprotocol/server-github'
    }

    expect(buildEnvSchemaFromKeys(serverCfg, ['GITHUB_TOKEN'], 'app')).toEqual([
      {
        key: 'GITHUB_TOKEN',
        scope: 'app',
        required: true,
        credential_ref: 'mcp:github:GITHUB_TOKEN'
      }
    ])
  })

  it('builds agent-safe HTTP MCP config from a runtime registration', () => {
    const result = buildMcpServerConfigFromRegistration({
      id: 'mcp:remote',
      name: 'remote',
      type: 'http',
      url: 'https://mcp.example.com/mcp',
      headers: [
        { key: 'X-Routing-Key', value: 'route-a' },
        { key: 'Authorization', value: 'Bearer secret' }
      ],
      bearerTokenEnvVar: 'MCP_TOKEN',
      credentialStorage: 'app'
    })

    expect(result).toEqual({
      name: 'remote',
      transport: 'http',
      url: 'https://mcp.example.com/mcp',
      source: 'http:https://mcp.example.com/mcp',
      headers: { 'X-Routing-Key': 'route-a' },
      bearer_token_env_var: 'MCP_TOKEN',
      env_schema: [{
        key: 'MCP_TOKEN',
        scope: 'app',
        required: true,
        credential_ref: 'mcp:remote:MCP_TOKEN'
      }]
    })
  })

  it('classifies common secret-bearing HTTP headers as sensitive', () => {
    expect(isSensitiveMcpHeader('Authorization')).toBe(true)
    expect(isSensitiveMcpHeader('X-API-Key')).toBe(true)
    expect(isSensitiveMcpHeader('X-Routing-Key')).toBe(false)
  })
})
