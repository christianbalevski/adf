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
      if (name === 'AgentNetworks') made.push(node.arguments![0]?.getText())
      given.set(name, !!node.arguments?.some(arg => arg.getText() === 'networks'
        || (ts.isObjectLiteralExpression(arg) && arg.properties.some(p => ts.isShorthandPropertyAssignment(p) && p.name.text === 'networks'))))
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  expect(made).toEqual(["() => settings.get('compute')"])
  for (const part of ['createComputeService', 'MeshManager', 'WsConnectionManager', 'AgentRuntimeBuilder', 'RuntimeService', 'agentLimits']) {
    expect(given.get(part), part).toBe(true)
  }
})
