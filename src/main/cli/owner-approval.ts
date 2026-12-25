import type { UncheckedAgentFile } from '../../shared/types/host-bindings.types'
import { cleanText } from '../../shared/utils/review-text'

/** What `adf host-bindings` and `adf mcp-access` share. */

/**
 * The command that allows exactly this. `names` are text from someone else:
 * where a shell could read them as more than a name, or outside a shell
 * (`adf` false), the revision alone says what is meant.
 */
export function exactCommand(program: string, op: string, names: string[], revision: string | null, adf: boolean): string {
  const safe = adf && names.every(name => /^[A-Za-z0-9_./\\:@+,=\- ]+$/.test(name) && !/^-|\\$/.test(name))
  const words = safe ? names.map(name => (/^[A-Za-z0-9_./:-]+$/.test(name) ? name : `"${name}"`)) : []
  return [program, op, ...words, revision, '--yes'].join(' ')
}

export function uncheckedText(unchecked: readonly UncheckedAgentFile[]): string[] {
  return unchecked.length > 0 ? [['Could not be checked:', ...unchecked.map(u => `  ${cleanText(u.filePath)}: ${cleanText(u.reason)}`)].join('\n')] : []
}
