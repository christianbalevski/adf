import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { expect, it } from 'vitest'

// The daemon's entry point starts a process, so its source is read instead.
// A part that got no limits, or limits of its own, would not see the owner's.
it('the daemon makes one AgentNetworks from its settings and hands it to every part', () => {
  const file = join(__dirname, '../../../src/main/daemon/index.ts')
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
  const made: string[] = []
  const given = new Map<string, boolean>()
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) || ts.isCallExpression(node)) {
      const name = node.expression.getText()
      if (name === 'AgentNetworks') made.push(node.arguments!.map(arg => arg.getText()).join(', '))
      given.set(name, !!node.arguments?.some(arg => arg.getText() === 'networks'
        || (ts.isObjectLiteralExpression(arg) && arg.properties.some(p => ts.isShorthandPropertyAssignment(p) && p.name.text === 'networks'))))
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  expect(made).toEqual(["() => settings.get('compute'), () => trackedLimits(settings)"])
  for (const part of ['createComputeService', 'MeshManager', 'WsConnectionManager', 'AgentRuntimeBuilder', 'RuntimeService']) {
    expect(given.get(part), part).toBe(true)
  }
})

// Type checking then finds a caller that forgets the limit. Optional, it would read as "no limit".
it.each([
  ['services/container-routing.ts', 'network'],
  ['tools/built-in/mcp-install.tool.ts', 'networks'],
  ['services/compute-browser-info.ts', 'network'],
])('%s requires the limit', (path, name) => {
  const file = join(__dirname, '../../../src/main', path)
  const found: boolean[] = []
  const visit = (node: ts.Node): void => {
    if ((ts.isPropertySignature(node) || ts.isParameter(node)) && node.name.getText() === name) found.push(!!node.questionToken || (ts.isParameter(node) && !!node.initializer))
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true))
  expect(found.length).toBeGreaterThan(0)
  expect(found).not.toContain(true)
})
