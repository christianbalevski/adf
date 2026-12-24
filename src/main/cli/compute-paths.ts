// The two sides of `adf compute cp`: ENVIRONMENT:PATH.

import type { ExecutionTarget } from '../../shared/types/compute.types'
import { registeredEndpoint } from '../../shared/utils/compute-targets'

export const TRANSFER_BUILT_INS = ['vfs', 'isolated', 'shared', 'host'] as const

export interface NamedTarget { alias: string; target: ExecutionTarget }

export interface TransferRequest { from: string; to: string; path: string; save_as?: string }

const FORM = 'Write each side as ENVIRONMENT:PATH, for example vfs:notes/a.md or host:a.md.'

/** The first colon ends the name, so the path may hold more of them. */
function side(text: string, named: NamedTarget[]): { environment: string; path: string } {
  // Environment paths are relative, so x:/ and x:\ can only be a Windows drive.
  if (/^[a-z]:[\\/]/i.test(text) || /^(-$|[\\/~.])/.test(text)) {
    throw new Error(text + ' is a path on this computer. ' + FORM + ' host: is the agent’s folder on the runtime’s computer.')
  }
  const colon = text.indexOf(':')
  if (colon < 1) throw new Error('No environment in "' + text + '". ' + FORM)
  return { environment: environmentName(text.slice(0, colon), named), path: text.slice(colon + 1) }
}

/** The alias the runtime routes by. An external target may also be given by ID, and a registered endpoint by display name. */
function environmentName(key: string, named: NamedTarget[]): string {
  if (TRANSFER_BUILT_INS.some(name => name === key)) return key
  const exact = named.find(t => t.alias === key || t.target.id === key)
  if (exact) return exact.alias
  const byName = named.filter(t => t.target.name === key && registeredEndpoint(t.target.id) === t.target.id)
  if (byName.length === 1) return byName[0].alias
  if (byName.length) throw new Error('Several environments are named ' + key + '. Use one of ' + byName.map(t => t.alias).join(', ') + '.')
  throw new Error('No environment named ' + key + '. Use ' + [...TRANSFER_BUILT_INS, ...named.map(t => t.alias)].join(', ') + '.')
}

export function parseTransfer(from: string, to: string, named: NamedTarget[]): TransferRequest {
  const source = side(from, named)
  const destination = side(to, named)
  if (!source.path) throw new Error('Name a file or folder after ' + from)
  if (source.environment === destination.environment) throw new Error('Choose two different environments.')
  const name = source.path.split(/[\\/]/).filter(Boolean).at(-1) ?? ''
  const saveAs = /[\\/]$/.test(destination.path) ? destination.path + name : destination.path
  return {
    from: source.environment, to: destination.environment, path: source.path,
    ...(saveAs && saveAs !== source.path && { save_as: saveAs }),
  }
}
