import { describe, expect, it } from 'vitest'
import { fileUrlLeavesComputer, folderFileUrl } from '../../src/shared/utils/file-url'

const LOCAL = folderFileUrl('C:\\Program Files\\ADF #1\\out\\renderer')
const SHARE = folderFileUrl('\\\\box-1\\apps\\ADF Studio\\out\\renderer')

describe('fileUrlLeavesComputer', () => {
  it('lets local files and other schemes through', () => {
    for (const url of [
      'file:///C:/Program%20Files/ADF%20%231/out/renderer/index.html?agentWindows=1#x',
      'file:///Z:/adf/out/renderer/index.html', // a mapped drive
      'file:///opt/adf/out/renderer/assets/a.js',
      'file:///C:/a//b.png',
      'https://attacker.example/x.png', 'http://127.0.0.1:5173/', 'data:image/png;base64,AA//', 'blob:file:///x', 'adf-file://x/y.png', 'devtools://devtools/x',
    ]) expect(fileUrlLeavesComputer(url, LOCAL), url).toBe(false)
  })

  it('names a host or a device', () => {
    for (const url of [
      'file://attacker.example/share/x.png', 'FILE://attacker.example/share/x.png', 'file://192.0.2.1/s/x',
      'file:////attacker.example/share/x.png', 'file://///attacker.example/share/x.png',
      'file://localhost//attacker.example/share/x.png', 'file://localhost/C:/x.png',
      'file:///%5C%5Cattacker.example/share/x.png', 'file:///%2Fattacker.example/share/x.png', 'file:\\\\attacker.example\\share\\x.png',
      'file:////%3F/UNC/attacker.example/share/x.png', 'file:///%3F%3F/UNC/attacker.example/x', 'file:////./pipe/x', 'file://%3F/UNC/attacker.example/x',
    ]) expect(fileUrlLeavesComputer(url, LOCAL), url).toBe(true)
  })

  it('Studio on a share loads its own files, and no others from there', () => {
    for (const url of [
      'file://box-1/apps/ADF%20Studio/out/renderer/index.html?agentWindows=1',
      'file://BOX-1/Apps/ADF%20Studio/out/renderer/assets/index.js',
      'file:////box-1/apps/ADF%20Studio/out/renderer/index.html',
    ]) {
      expect(fileUrlLeavesComputer(url, SHARE), url).toBe(false)
      expect(fileUrlLeavesComputer(url, folderFileUrl('\\\\?\\UNC\\box-1\\apps\\ADF Studio\\out\\renderer')), url).toBe(false)
    }
    for (const url of [
      'file://box-1/apps/other/x.png', 'file://box-1/apps/ADF%20Studio/out/renderer-2/x.png',
      'file://box-1/apps/ADF%20Studio/out/renderer/%2E%2E/%2E%2E/x.png', 'file://attacker.example/share/x.png',
    ]) expect(fileUrlLeavesComputer(url, SHARE), url).toBe(true)
  })
})
