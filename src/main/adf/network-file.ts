import type { AdfDatabase } from './adf-database'
import { skillsRegistryRefusal } from './skill-indexer'
import { NETWORK_FILE, type NetworkRule } from '../../shared/utils/agent-network'

const OWNER_FILE_ERROR = 'Only the owner can change the network limit, in Settings → Compute → Agents.'

/** The network limit in a file belongs to the owner. Every change of a file
 * through AdfWorkspace, which agents use, passes here. */
export function refuseOwnerFile(...paths: string[]): void {
  if (paths.includes(NETWORK_FILE)) throw Object.assign(new Error(OWNER_FILE_ERROR), { statusCode: 403 })
}

/** Why no agent may do this to a file, or null: the runtime writes it, or its
 * owner does. Asked before a protection denial, so the owner is not asked. */
export function ownedFileRefusal(path: string, verb: string): string | null {
  return path.replace(/^\.?\//, '') === NETWORK_FILE ? OWNER_FILE_ERROR : skillsRegistryRefusal(path, verb)
}

/** Owner writes: template edits, and the copy a child or a clone keeps. */
export function writeNetworkFile(db: AdfDatabase, rule: NetworkRule | undefined): void {
  if (rule) {
    db.writeFile(NETWORK_FILE, Buffer.from(JSON.stringify({ ...rule, unreadable: undefined })), 'application/json', 'read_only')
    db.setFileProtection(NETWORK_FILE, 'read_only')
  } else if (db.fileExists(NETWORK_FILE)) {
    db.setFileProtection(NETWORK_FILE, 'none')
    db.deleteFile(NETWORK_FILE)
  }
}
