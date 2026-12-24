import { REMOTE_WAITING_PREFIX } from './remote/connector'

export const RECOVERY_HINT = 'The daemon log says why it did not start or answer (Help → Open Daemon Log).'

/**
 * The one notification while Studio waits for an unreachable remote daemon,
 * from the connector's progress line "Waiting for the remote ADF daemon at
 * <url> (attempt n; …): <reason>". The URL holds colons, so the line is cut
 * at " (attempt ".
 */
export function remoteWaitingNotice(progress: string): string {
  const at = progress.indexOf(' (attempt ')
  return `${at > 0 ? progress.slice(0, at) : REMOTE_WAITING_PREFIX}. Studio keeps trying.`
}
