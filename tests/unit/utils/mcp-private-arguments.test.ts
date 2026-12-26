/** Which arguments of a Settings server count as something of the owner. */
import { describe, expect, it } from 'vitest'
import { hasPrivateArguments } from '../../../src/main/services/mcp-private-arguments'
import type { McpServerRegistration } from '../../../src/shared/types/ipc.types'

const npm = (...args: string[]): McpServerRegistration => ({ id: 'r', name: 's', type: 'npm', npmPackage: '@scope/pkg', args })
const run = (command: string, ...args: string[]): McpServerRegistration => ({ id: 'r', name: 's', type: 'custom', command, args })

describe('arguments that ask nothing', () => {
  it.each<[string, McpServerRegistration]>([
    ['none', { ...npm(), args: undefined }],
    ['empty ones', npm('', '')],
    ['the package of an npm server', npm('-y', '@scope/pkg')],
    ['the package, then harmless ones', npm('-y', '@scope/pkg', '--headless')],
    ['npx and its package', run('npx', '-y', '@scope/pkg@1.2.3')],
    ['npx with a package apart from the command', run('npx', '-y', '-p', '@scope/pkg', 'serve')],
    ['uvx and its package', run('uvx', 'mcp-server-time==1.0')],
    ['uvx from a public address', run('uvx', '--from', 'git+https://github.com/x/y@v1', 'tool', '--read-only')],
    ['uv tool run', run('uv', 'tool', 'run', 'some-tool')],
    ['a flag', npm('--headless')],
    ['a flag and a number', npm('--port', '3000')],
    ['a flag with a value', npm('--log-level=debug', '--port=3000')],
    ['a list', npm('--toolsets', 'repos,issues,pull_requests')],
    ['a boolean, a version and sizes', npm('true', 'v1.2.3', '512mb', '30s', '1280x720')],
    ['flags with digits in the name', npm('--s3-bucket', 'files', '--http2-only', '--e2e', '--i18n', '--h264', '--ipv4', '--base64')],
    ['a short flag', run('docker', 'run', '-i', '--rm', '-v2')],
    ['the end of the flags', npm('--', 'serve')],
    ['a time zone', run('uvx', 'mcp-server-time', '--local-timezone=America/New_York')],
    ['a time zone of three parts', npm('--tz', 'America/Argentina/Buenos_Aires')],
    ['cloud regions', npm('--region', 'us-east-1', '--aws-region=us-gov-west-1', 'europe-west4')],
    ['a number that is not text', npm('--port', 3000 as unknown as string)],
    ['a Python module', run('python', '-m', 'my_server')],
  ])('%s', (_, registration) => { expect(hasPrivateArguments(registration)).toBe(false) })
})

describe('arguments that can hold a key, an address or a path', () => {
  it.each<[string, McpServerRegistration]>([
    ['a secret-like flag and its value', npm('--api-key', 'abc')],
    ['a secret-like flag with its value', npm('--api-key=abc')],
    ['--token', npm('--token', 'abc')],
    ['--password', npm('--password=abc')],
    ['a secret-like flag in camel case', npm('--apiKey', 'abc')],
    ['--apikey', npm('--apikey', 'abc')],
    ['--pass', npm('--pass', 'abc')],
    ['a flag with pwd in its name', npm('--db-pwd=abc')],
    ['--auth alone', npm('--auth')],
    ['--secret alone', npm('--secret')],
    ['--credential alone', npm('--credential')],
    ['a variable with a secret-like name, attached', run('docker', 'run', '-eDB_PW=hunter')],
    ['a password attached to a flag', npm('-pS3cr3tX')],
    ['a password of letters attached to a flag', npm('-pXkqhTzvbWmLrNsYdQwErTy')],
    ['a password with digits at its end attached to a flag', npm('-phunter42')],
    ['a long word as the name of a flag', npm('--abcdefghijklmnop')],
    ['a mixed text as the name of a flag', npm('--a8f9e7c6d5')],
    ['many short parts, without a long search', npm(`--${'a-'.repeat(38)}!`)],
    ['a number of 9 digits', npm('123456789')],
    ['a long word in a list', npm('repos,abcdefghijklmnop')],
    ['a path that starts like a time zone', npm('Europe/a/b/c')],
    ['words and a number that are no region', npm('us-east-12')],
    ['a relative path', npm('data/files')],
    ['something that is not text', npm({ token: 'abc' } as unknown as string)],
    ['a private value of a harmless flag', npm('--db=postgres://u:p@host/db')],
    ['a connection string', npm('postgres://u:p@host/db')],
    ['an address', npm('https://example.com/mcp')],
    ['a host name', npm('--host', 'db.example.com')],
    ['an IP address', npm('192.168.1.20')],
    ['a Windows path', npm('C:\\Users\\me')],
    ['a path', npm('/home/me')],
    ['an email', npm('me@example.com')],
    ['JSON', npm('{"a":1}')],
    ['a variable with its value', run('docker', 'run', '-e', 'MODE=x')],
    ['a long mixed text', npm('ghp_16C7e42F292c6912E7710c838347Ae178B4a')],
    ['a short mixed text', npm('a1b2c3')],
    ['a word of 16 letters', npm('abcdefghijklmnop')],
    ['a long list', npm(Array(20).fill('word').join(','))],
    ['another package than the one of the server', npm('-y', '@other/pkg')],
    ['a path after the package', run('npx', '-y', '@scope/pkg', '/home/me')],
    ['a path after a source', run('uvx', '--from', 'pkg', 'tool', '/home/me')],
    ['a source flag that belongs to the server', run('uvx', 'pkg', '--from', '/home/me')],
    ['a token in the package address', run('uvx', 'git+https://token@github.com/x/y')],
    ['a token in the source address', run('uvx', '--from', 'git+https://token@github.com/x/y', 'tool')],
    ['a token in a named address', run('uvx', '--from', 'y @ git+https://u:p@github.com/x/y', 'tool')],
    ['a query in the package address', run('npx', 'https://example.com/pkg.tgz?sig=x')],
    ['a private index', run('uvx', '--index-url', 'https://u:p@pypi.example/simple', 'pkg')],
    ['a registry before the package', run('npx', '--registry=https://npm.example', 'pkg')],
    ['a secret-like flag before the package', run('npx', '--auth-token', 'abc', 'pkg')],
    ['an argument of a PyPI server run with uvx', { ...run('uvx', '/home/me'), type: 'uvx', pypiPackage: 'pkg' }],
  ])('%s', (_, registration) => { expect(hasPrivateArguments(registration)).toBe(true) })
})
