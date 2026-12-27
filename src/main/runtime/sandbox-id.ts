const escape = (part: string): string => part.replace(/[%:]/g, (c) => (c === '%' ? '%25' : '%3A'))

/**
 * The CodeSandboxService id of one sandbox of an agent: the agent's own, or the
 * one that `kind` and further parts (a file, a point, a loop) name. The parts are
 * joined by `:` and escaped, so different parts never give the same id.
 */
export function sandboxIdFor(agentId: string, ...parts: string[]): string {
  return [agentId, ...parts].map(escape).join(':')
}

/**
 * The owner key (the `agent` option of CodeSandboxService) of callers that know
 * an agent by its config id. The others pass the file path. The id comes from
 * the agent's file, so the prefix keeps it from being equal to a path.
 */
export const configIdOwner = (configId: string): string => `id:${configId}`
