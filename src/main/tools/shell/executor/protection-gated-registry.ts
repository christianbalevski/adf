/**
 * Protection-gated registry wrapper for the shell pipeline.
 *
 * Wraps the shell's ToolRegistry so ANY tool execution inside a pipeline —
 * command handlers, output redirects (`>` → fs_write), scripts, xargs, $()
 * substitutions — that is denied by a data protection (file/meta/config lock)
 * pauses for a HIL override approval instead of failing. On approve the exact
 * (possibly human-modified) call re-executes with a one-time bypass.
 *
 * Same Proxy idiom as authorizedRegistry (commands/code.ts): shell handlers
 * build tool inputs from parsed flags, so the agent cannot forge
 * `_protection_override` via a command flag. Authorized scripts never hit this
 * path — their calls carry `_authorized`, so no protection denial arises.
 */

import type { ToolExecutionContext, ToolRegistry } from '../../tool-registry'
import type { AdfWorkspace } from '../../../adf/adf-workspace'
import { asksOwner, withProtectionOverride, type ToolResult } from '../../../../shared/types/tool.types'
import { refusalAdvice } from '../../../runtime/owner-refusals'
import type { ShellGate } from '../commands/types'

export function protectionGatedRegistry(registry: ToolRegistry, gate: ShellGate): ToolRegistry {
  return new Proxy(registry, {
    get(target, prop, receiver) {
      if (prop === 'executeTool') {
        return async (name: string, input: unknown, ws: AdfWorkspace, context?: ToolExecutionContext): Promise<ToolResult> => {
          let result = await target.executeTool(name, input, ws, context)
          let args = (input ?? {}) as Record<string, unknown>
          while (result.isError && result.protection) {
            if (!asksOwner(result.protection, gate.authorized) || !gate.onProtectionBlocked) return result

            const decision = await gate.onProtectionBlocked(name, args, result.protection, gate.command ?? name)
            if (!decision.approved) {
              return {
                content: `${result.content} Override rejected by the user.${refusalAdvice(decision.feedback)}`,
                isError: true
              }
            }
            args = decision.modifiedArgs ?? args
            result = await target.executeTool(name, withProtectionOverride(args, result.protection), ws)
            // Only a tool that names its requests may ask again (what was approved changed).
            if (!result.protection?.request) break
          }
          return result
        }
      }
      return Reflect.get(target, prop, receiver)
    },
  })
}
