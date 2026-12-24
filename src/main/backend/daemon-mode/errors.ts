/**
 * Errors daemon-mode handlers throw. An invoke handler that throws makes the
 * renderer's `ipcRenderer.invoke` reject with the message, which the existing
 * error UI shows; nothing is swallowed.
 */

export const DAEMON_MODE_UNAVAILABLE = 'daemon_mode_unavailable'
const BACKEND_NOT_CONNECTED = 'backend_not_connected'

/**
 * A step this runtime cannot do: a native dialog or folder of this computer
 * for a remote runtime, or an action on an open file whose agent the daemon
 * no longer has. `detail` says why.
 */
export class DaemonModeUnavailableError extends Error {
  readonly code = DAEMON_MODE_UNAVAILABLE
  constructor(readonly what: string, readonly detail?: string) {
    super(`${what} is not available${detail ? ` (${detail})` : ''}`)
    this.name = 'DaemonModeUnavailableError'
  }
}

/** Studio could not reach the daemon (not started, refused, exited). */
export class BackendNotConnectedError extends Error {
  readonly code = BACKEND_NOT_CONNECTED
  constructor(message: string) {
    super(message)
    this.name = 'BackendNotConnectedError'
  }
}
