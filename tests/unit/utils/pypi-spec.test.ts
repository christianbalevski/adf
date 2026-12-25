import { describe, it, expect } from 'vitest'
import { assertPypiSpec } from '../../../src/main/utils/pypi-spec'

describe('assertPypiSpec', () => {
  it('accepts PyPI requirements and https URLs', () => {
    for (const [p, v] of [
      ['mcp-server-fetch'], ['mcp-server-fetch', '1.2.3'], ['Zope.Interface', '5!1.0rc1+local.1'], ['x', 'latest'], ['x', ''],
      ['mcp[cli]'], ['mcp[cli,rich]==1.2.*'], ['pkg@1.0.0'], ['pkg>=1.0, <2'], ['pkg ~= 1.4'],
      ['git+https://example.com/org/repo@v1.0'], ['https://example.com/pkg-1.0-py3-none-any.whl'],
    ]) expect(() => assertPypiSpec(p, v), p).not.toThrow()
  })

  it('rejects options, paths and other schemes', () => {
    for (const [p, v] of [
      [''], ['-e'], ['--index-url=https://attacker.example'], ['.'], ['..'], ['./pkg'], ['../pkg'], ['/tmp/pkg'], ['C:\\pkg'], ['C:/pkg'],
      ['a/b'], ['file:///tmp/pkg'], ['git+file:///tmp/pkg'], ['pkg @ file:///tmp/pkg'], ['pkg-1.0-py3-none-any.whl'], ['pkg.tar.gz'],
      ['pkg\n--with'], ['x', '--with'], ['x', '../y'], ['x', '1 --with y'],
    ]) expect(() => assertPypiSpec(p, v), p).toThrow(/Invalid Python package/)
  })

  it('says what is wrong and what works', () => {
    const works = /Use a name on PyPI, .* https:\/\/ or git\+https:\/\//
    for (const path of ['C:\\pkg', 'C:/pkg', '/tmp/pkg', './pkg', '..', '~/pkg', 'file:///tmp/pkg', 'pkg @ file:///tmp/pkg', 'pkg.tar.gz']) {
      expect(() => assertPypiSpec(path), path).toThrow(/local paths are not supported/)
      expect(() => assertPypiSpec(path), path).toThrow(works)
    }
    expect(() => assertPypiSpec('http://example.com/pkg.whl')).toThrow(/this kind of address is not supported/)
    expect(() => assertPypiSpec('my pkg')).toThrow(works)
    for (const named of ['pkg @ https://example.com/pkg.whl', 'pkg[cli]@git+https://example.com/org/repo']) {
      expect(() => assertPypiSpec(named), named).toThrow(/a name together with an address is not supported\. Give the address alone/)
    }
  })
})
