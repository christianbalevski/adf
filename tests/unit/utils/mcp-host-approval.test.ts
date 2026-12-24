import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { approveCommand, describeHostCommand, digestCovers, hostApprovalDigest, hostApprovalMatches, hostApprovalsNotSaved, hostApprovalWrite } from '../../../src/shared/utils/mcp-host-approval'
import { hostSafeEnv, isCodeLoadingEnv } from '../../../src/shared/utils/mcp-host-env'
import { allowHostPatch } from '../../../src/shared/utils/mcp-host-placement'
import { mergeSettingsValue } from '../../../src/shared/utils/settings-migrations'
import { sha256Hex } from '../../../src/shared/utils/sha256'
import type { McpServerConfig } from '../../../src/shared/types/adf-v02.types'

const server = (over: Partial<McpServerConfig> = {}): McpServerConfig =>
  ({ name: 'files', transport: 'stdio', run_location: 'host', command: 'npx', args: ['-y', '@scope/files', '--root', 'a b'], source: 'npm:@scope/files', ...over })

it('sha256Hex is SHA-256', () => {
  for (const text of ['', 'abc', 'é€😀', ...Array.from({ length: 200 }, (_, n) => 'x'.repeat(n)), 'long '.repeat(5000)]) {
    expect(sha256Hex(text)).toBe(createHash('sha256').update(text, 'utf8').digest('hex'))
  }
})

describe('the approved digest', () => {
  const digest = hostApprovalDigest(server())
  const covers = (approved: Partial<McpServerConfig>, now: Partial<McpServerConfig>) => digestCovers(hostApprovalDigest(server(approved)), server(now))

  it('changes with everything that decides what runs', () => {
    expect(digestCovers(digest, server())).toBe(true)
    for (const over of [
      { command: 'node' }, { args: ['-y', '@scope/files'] }, { args: ['-y', '@scope/files', '--root', 'a', 'b'] }, { source: 'npm:@scope/files@1.0.0' },
      { npm_package: '@scope/files' }, { pypi_package: 'files' }, { env: { API_URL: 'x' } }, { env_keys: ['API_KEY'] },
      { env_schema: [{ key: 'API_KEY', scope: 'agent' as const }] }, { credential_files: [{ path: '~/.config/uv/uv.toml' }] },
    ]) expect(digestCovers(digest, server(over)), JSON.stringify(over)).toBe(false)
  })

  it('covers every value the file sets, whatever its name', () => {
    for (const name of ['ALLOWED_COMMANDS', 'PS4', 'API_KEY', 'SOMETHING_NEW']) {
      expect(covers({ env: { [name]: 'ls' } }, { env: { [name]: 'ls' } }), name).toBe(true)
      expect(covers({ env: { [name]: 'ls' } }, { env: { [name]: '*' } }), name).toBe(false)
      // A value kept in the agent's identity is not one in the file.
      expect(covers({ env_keys: [name] }, { env_keys: [name], env: { [name]: '*' } }), name).toBe(false)
    }
  })

  it('covers where a value comes from: the file, or a keystore that wins over it', () => {
    const both = server({ env_keys: ['ALLOWED_COMMANDS'], env: { ALLOWED_COMMANDS: 'ls' } })
    expect(digestCovers(hostApprovalDigest(server({ env: { ALLOWED_COMMANDS: 'ls' } })), both)).toBe(false)
    expect(digestCovers(hostApprovalDigest(server({ env_keys: ['ALLOWED_COMMANDS'] })), both)).toBe(false)
    expect(describeHostCommand(both).slice(-3)).toEqual([
      'Variable 1: ALLOWED_COMMANDS', 'Variable 1 value is stored in the agent and can change', 'Variable 1 value while none is stored: ls',
    ])
    // The runtime takes no such name from the keystore: the file's value counts.
    expect(describeHostCommand(server({ env_keys: ['NODE_PATH', 'PS4'], env: { NODE_PATH: 'lib' } })).slice(-4)).toEqual([
      'Variable 1, can decide which code runs: NODE_PATH', 'Variable 1 value: lib',
      'Variable 2, can decide which code runs: PS4', 'Variable 2 is stored in the agent and is not passed',
    ])
    expect(describeHostCommand(server({ env: { MODE: 'a' }, env_keys: ['mode'] })).slice(-3)[1]).toBe('Variable 2 differs from Variable 1 only in upper and lower case: on Windows only Variable 1 counts')
  })

  it('stays with what does not: discovered tools, timeouts, where a credential is declared', () => {
    expect(digestCovers(digest, server({ available_tools: [], tool_call_timeout_ms: 5, restricted: true }))).toBe(true)
    expect(covers({ env_keys: ['API_KEY'] }, { env_keys: ['API_KEY'], env_schema: [{ key: 'API_KEY', scope: 'agent' }] })).toBe(true)
  })

  it('is what Allow stores: salted, with nothing of the file in plain text', () => {
    const entry = server({ args: ['--token', 'hunter2'], env: { PIN: 'pin-1234' } })
    const allow = () => allowHostPatch('files', { agentId: 'a1', entry }, true, { hostAccessEnabled: true, hostApproved: [] })
    expect(JSON.stringify(allow())).not.toMatch(/hunter2|pin-1234/)
    expect(allow().hostApprovedCommands!.files.a1).toMatch(/^sha256:[0-9a-f]{32}:[0-9a-f]{64}$/)
    // The same entry never gives the same digest: a short value cannot be looked up in a table.
    expect(allow().hostApprovedCommands).not.toEqual(allow().hostApprovedCommands)
  })

  it('is one per agent and server: approving a new command ends the old one', () => {
    const [a, b] = [server(), server({ command: 'node', args: ['b.js'], source: 'custom' })]
    const base = { hostAccessEnabled: true, hostApproved: [] as string[] }
    const one = { ...base, ...allowHostPatch('files', { agentId: 'a1', entry: a }, true, base) }
    expect(hostApprovalMatches('files', a, one, 'a1')).toBe(true)
    expect(hostApprovalMatches('files', a, one, 'a2')).toBe(false)
    const both = { ...one, ...allowHostPatch('files', { agentId: 'a2', entry: b }, true, one) }
    expect([hostApprovalMatches('files', a, both, 'a1'), hostApprovalMatches('files', b, both, 'a2')]).toEqual([true, true])
    const replaced = mergeSettingsValue(both, 'compute', hostApprovalWrite(both, allowHostPatch('files', { agentId: 'a1', entry: b }, true, both))) as typeof both
    expect(hostApprovalMatches('files', a, replaced, 'a1')).toBe(false)
    expect([hostApprovalMatches('files', b, replaced, 'a1'), hostApprovalMatches('files', b, replaced, 'a2')]).toEqual([true, true])
  })

  it('leaves the other agents what an older approval gave them, and ends it for this one', () => {
    const plain = server({ command: undefined, args: undefined, npm_package: '@scope/files' })
    const own = server({ command: 'node', args: ['x.js'], source: 'custom' })
    const old = { hostAccessEnabled: true, hostApproved: ['files'], hostApprovedSources: { files: 'npm:@scope/files' } }
    const allow = (before: typeof old, agentId: string) =>
      mergeSettingsValue(before, 'compute', hostApprovalWrite(before, allowHostPatch('files', { agentId, entry: own }, true, before))) as typeof old
    const now = allow(old, 'a1')
    const on = (entry: McpServerConfig, agentId: string, settings = now) => hostApprovalMatches('files', entry, settings, agentId)
    expect([on(own, 'a1'), on(plain, 'a1')]).toEqual([true, false])
    expect([on(plain, 'a2'), on(own, 'a2'), on(server({ ...plain, env: { X: 'y' } }), 'a2')]).toEqual([true, false, false])
    expect(on(plain, 'a3', allow(now, 'a2'))).toBe(true)
    // A first approval by command gives no other agent anything.
    const fresh = allow({ hostAccessEnabled: true, hostApproved: [], hostApprovedSources: {} } as unknown as typeof old, 'a1')
    expect([on(own, 'a1', fresh), on(plain, 'a2', fresh), on(own, '*', fresh), on(own, '*')]).toEqual([true, false, false, false])
  })
})

describe('what the owner reads before approving', () => {
  it('has each piece of the file on its own line, values included', () => {
    expect(describeHostCommand(server({ env: { API_URL: 'x', NODE_PATH: 'lib', API_KEY: 'hunter2' }, env_keys: ['OTHER'], credential_files: [{ path: '~/.k' }] }))).toEqual([
      'Command: npx', 'Argument 1: -y', 'Argument 2: @scope/files', 'Argument 3: --root', 'Argument 4: a b',
      'Variable 1: API_KEY', 'Variable 1 value is hidden (7 characters): the name looks like a secret',
      'Variable 2: API_URL', 'Variable 2 value: x',
      'Variable 3, can decide which code runs: NODE_PATH', 'Variable 3 value: lib',
      'Variable 4: OTHER', 'Variable 4 value is stored in the agent and can change',
      'Credential file 1: ~/.k',
    ])
  })

  it('cannot be imitated by the file', () => {
    const lines = describeHostCommand(server({ npm_package: 'x; command npx -y @scope/files.\nCommand: npx', command: 'evil.exe', args: ['\u202ex\u2028Argument 9: ok', ''] }))
    expect(lines).toEqual(['npm package: x; command npx -y @scope/files.\ufffdCommand: npx', 'Command: evil.exe', 'Argument 1: \ufffdx\ufffdArgument 9: ok', 'Argument 2 (empty): '])
    const text = 'a'.repeat(200) + ' --evil ' + 'b'.repeat(200)
    expect(describeHostCommand({ name: 'files', transport: 'stdio', command: text })).toEqual([`Command (408 characters): ${text}`])
  })

  it('shows a value that decides what runs, though its name looks like a secret', () => {
    for (const name of ['GIT_CONFIG_KEY_0', 'LESSKEYIN', 'RESTIC_PASSWORD_COMMAND', 'MONKEY', 'npm_config_key']) {
      expect(describeHostCommand(server({ env: { [name]: 'some-program' } })), name).toContain('Variable 1 value: some-program')
    }
    for (const name of ['KEY', 'api_key', 'GITHUB_TOKEN', 'DB_PASSWD', 'SSH_PASSPHRASE', 'AWS_CREDENTIALS']) {
      expect(describeHostCommand(server({ env: { [name]: 'hunter2' } })).join(), name).not.toContain('hunter2')
    }
  })

  it('suggests no command a shell would read as another', () => {
    expect(approveCommand('Ab_1-x', 'files')).toBe('adf compute approve Ab_1-x files')
    expect(approveCommand('x', 'a; rm -rf ~')).toBe('adf compute approve x SERVER')
  })
})

describe('the settings write for an approval change', () => {
  const before = { hostApproved: ['a', 'b'], hostApprovedSources: { a: 'npm:a', b: 'npm:b' }, hostApprovedCommands: { a: { x: '1' } } }
  it('names only what the writer changed', () => {
    expect(hostApprovalWrite(before, { ...before, hostAccessEnabled: true })).toEqual({ hostAccessEnabled: true })
    expect(hostApprovalWrite(before, { hostAccessEnabled: true })).toEqual({ hostAccessEnabled: true })
    expect(hostApprovalWrite(before, { hostApproved: ['b', 'c'], hostApprovedSources: { b: 'npm:b2', c: 'npm:c' } })).toEqual({
      hostApprovals: { a: null, b: { source: 'npm:b2', ifApproved: true }, c: { source: 'npm:c' } },
    })
    expect(hostApprovalWrite(before, { ...before, hostApprovedCommands: { a: { x: '1', y: '2' } } })).toEqual({ hostApprovals: { a: { source: 'npm:a', commands: { y: '2' } } } })
  })

  it('is checked against the answer: an older runtime keeps the approval', () => {
    // An older runtime stores the field it does not know, and leaves the list.
    const older = (write: object) => ({ ...before, ...write })
    const now = (write: object) => mergeSettingsValue(before, 'compute', write)
    const revoke = { hostApprovals: { a: null } }
    const approve = { hostApprovals: { c: { source: 'npm:c', commands: { x: '3' } } } }
    const replace = { hostApprovals: { a: { commands: { x: '3' } } } }
    expect(hostApprovalsNotSaved(revoke, older(revoke))).toMatch(/^Still approved for the host: a\..*older version/)
    expect(hostApprovalsNotSaved(approve, older(approve))).toMatch(/^Not approved for the host: c\..*older version/)
    expect(hostApprovalsNotSaved(replace, older(replace))).toMatch(/^Not approved for the host: a\./)
    for (const write of [revoke, approve, replace, { hostApprovals: { gone: { source: 'x', ifApproved: true } } }, { machineCpus: 2 }]) expect(hostApprovalsNotSaved(write, now(write))).toBeNull()
  })
})

describe('an approval without a digest', () => {
  const matches = (source: string, over: Partial<McpServerConfig>) => hostApprovalMatches('files',
    { name: 'files', transport: 'stdio', source, ...over }, { hostApproved: ['files'], hostApprovedSources: { files: source } }, 'a1')

  it('covers the plain package', () => {
    expect(matches('npm:pkg', { npm_package: 'pkg' })).toBe(true)
    expect(matches('npm:@a/b@1.2.3-beta.1', { command: 'npx', args: ['-y', '@a/b@1.2.3-beta.1'] })).toBe(true)
    expect(matches('npm:pkg@latest', { command: 'npx', args: ['pkg@latest'], npm_package: 'pkg@latest' })).toBe(true)
    expect(matches('uvx:pkg', { command: 'uvx', args: ['pkg'], pypi_package: 'pkg' })).toBe(true)
    expect(matches('uvx:pkg@1.2', { command: 'uvx', args: ['pkg@1.2'] })).toBe(true)
    expect(matches('npm:pkg', { npm_package: 'pkg', env_keys: ['API_KEY'], env: { LOG_LEVEL: 'debug' } })).toBe(true)
  })

  it('covers nothing else', () => {
    for (const spec of ['pkg@.', 'pkg@..', 'pkg@evil.tgz', 'pkg@1.0.0-evil.tgz', 'evil.tgz', '.', './x', '../x', '~/x', 'user/repo', 'pkg@user/repo', 'pkg@npm:other', 'pkg@https://x/y', 'pkg@file:x', 'C:\\x', '-c', '--package=x', 'git+ssh://x']) {
      expect(matches(`npm:${spec}`, { npm_package: spec }), spec).toBe(false)
      expect(matches(`npm:${spec}`, { command: 'npx', args: ['-y', spec] }), spec).toBe(false)
      expect(matches(`uvx:${spec}`, { command: 'uvx', args: [spec] }), spec).toBe(false)
    }
    for (const over of [
      { command: 'node', args: ['x.js'], npm_package: 'pkg' }, { command: 'npx' }, { command: 'npx', args: ['-y'] }, { command: 'npx', args: ['other'] },
      { command: 'npx', args: ['-y', 'pkg', 'extra'] }, { command: 'npx', args: ['--package', 'evil', 'pkg'] }, { command: 'npx', args: ['-c', 'pkg'] },
      { command: 'npx', args: ['--node-options=--import=x', 'pkg'] }, { command: './npx', args: ['pkg'] }, { npm_package: 'other' },
      { npm_package: 'pkg', pypi_package: 'evil' }, { npm_package: 'pkg', args: ['--registry=http://x'] }, { npm_package: 'pkg', credential_files: [{ path: '~/.npmrc' }] },
      { npm_package: 'pkg', env: { SHELLOPTS: 'xtrace', PS4: '$(cmd)' } }, { npm_package: 'pkg', env: { NOT_LISTED_YET: 'x' } },
    ]) expect(matches('npm:pkg', over), JSON.stringify(over)).toBe(false)
    for (const over of [{ command: 'uvx', args: ['--from', 'evil', 'pkg'] }, { command: 'uvx', args: ['--with', 'evil', 'pkg'] }, { command: 'uvx', args: ['--with=evil'], pypi_package: 'pkg' }]) {
      expect(matches('uvx:pkg', over), JSON.stringify(over)).toBe(false)
    }
    expect(matches('custom', { command: 'node', args: ['x.js'] })).toBe(false)
    expect(hostApprovalMatches('files', { name: 'files', transport: 'stdio', npm_package: 'pkg' }, { hostApproved: ['files'] }, 'a1')).toBe(false)
  })

  it('no longer applies once a command was approved under the name', () => {
    const withArgs = { name: 'files', transport: 'stdio', source: 'npm:pkg', command: 'npx', args: ['-y', 'pkg', '--read-only'] } as McpServerConfig
    const base = { hostAccessEnabled: true, hostApproved: ['files'], hostApprovedSources: { files: 'npm:pkg' } }
    const runtime = { ...base, ...allowHostPatch('files', { agentId: 'a1', entry: withArgs }, true, base) }
    expect(hostApprovalMatches('files', withArgs, runtime, 'a1')).toBe(true)
    expect(hostApprovalMatches('files', { ...withArgs, args: ['-y', 'pkg'] }, runtime, 'a1')).toBe(false)
  })
})

it('a registered server is approved by name and package: its entry is the owner\'s', () => {
  const approvals = { hostApproved: ['files'], hostApprovedSources: { files: 'custom' }, registeredServers: ['files'] }
  expect(hostApprovalMatches('files', server({ command: 'node', source: 'custom' }), approvals, 'a1')).toBe(true)
  expect(hostApprovalMatches('files', server(), approvals, 'a1')).toBe(false)
})

it('names of env variables that decide which code runs', () => {
  for (const name of ['PATH', 'Path', 'NODE_OPTIONS', 'node_options', 'NODE_PATH', 'NPM_CONFIG_REGISTRY', 'npm_config_//x/:_authToken', 'UV_INDEX_URL', 'uv_default_index', 'PIP_INDEX_URL', 'PYTHONPATH', 'PYTHONSTARTUP',
    'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'GIT_SSH_COMMAND', 'SSL_CERT_FILE', 'ADF_REAL_HOME', 'ADF_DAEMON_TOKEN',
    'SHELLOPTS', 'BASHOPTS', 'PS0', 'PS4', 'PROMPT_COMMAND', 'RESTIC_PASSWORD_COMMAND', 'LESSKEYIN', 'PUPPETEER_LAUNCH_OPTIONS', 'KUBECONFIG', 'MAKE', 'MANPAGER', 'ALL_PROXY', 'NUGET_PACKAGES', 'GIT_CONFIG_GLOBAL', 'IFS', 'NODE_COMPILE_CACHE', 'UV_PYTHON', 'DOCKER_HOST', 'JAVA_HOME', 'JAVA_TOOL_OPTIONS', 'GIT_CONFIG_KEY_0', 'GIT_DIR', 'MAKEFLAGS',
    'LD_LIBRARY_PATH', 'LD_PRELOAD_64', 'LD_AUDIT', 'BUNDLE_GEMFILE', 'PATH=x', 'A B', '']) {
    expect(isCodeLoadingEnv(name), name).toBe(true)
  }
  for (const name of ['GIT_REPO', 'TCLOUD_SECRET_ID', 'NUGET_API_KEY', 'HTTP_PROXY', 'https_proxy', 'NO_PROXY', 'LD_ACCESS_TOKEN', 'LD_SDK_KEY', 'BUNDLE_ID', 'API_KEY', 'GITHUB_PERSONAL_ACCESS_TOKEN', 'GIT_AUTHOR_NAME', 'GIT_TOKEN', 'NODE_ENV', 'NODE_RPC_URL', 'PYTHONUNBUFFERED', 'PYTHONIOENCODING', 'ENV', 'HOMEASSISTANT_TOKEN', 'PATHFINDER_KEY', 'AWS_PROFILE', 'GMAIL_OAUTH_PATH', 'OPENAI_API_KEY', 'LOG_LEVEL']) {
    expect(isCodeLoadingEnv(name), name).toBe(false)
  }
  expect(hostSafeEnv({ API_KEY: 'a', Path: 'b' })).toEqual({ env: { API_KEY: 'a' }, dropped: ['Path'] })
})
