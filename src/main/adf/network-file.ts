import type { AdfDatabase } from './adf-database'
import { NETWORK_FILE, type NetworkRule } from '../../shared/utils/agent-network'

export const OWNER_FILE_ERROR = 'Only the owner can change the network limit in ' + NETWORK_FILE + '.'

/** The network limit in a file belongs to the owner. Every change of a file
 * through AdfWorkspace, which agents use, passes here. */
export function refuseOwnerFile(...paths: string[]): void {
  if (paths.includes(NETWORK_FILE)) throw Object.assign(new Error(OWNER_FILE_ERROR), { statusCode: 403 })
}

/** Owner writes: template edits, and the copy a child or a clone keeps. */
export function writeNetworkFile(db: AdfDatabase, rule: NetworkRule | undefined): void {
  if (rule) {
    db.writeFile(NETWORK_FILE, Buffer.from(JSON.stringify(rule)), 'application/json', 'read_only')
    db.setFileProtection(NETWORK_FILE, 'read_only')
  } else if (db.fileExists(NETWORK_FILE)) {
    db.setFileProtection(NETWORK_FILE, 'none')
    db.deleteFile(NETWORK_FILE)
  }
}
