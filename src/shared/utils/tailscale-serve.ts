/** The tailnet HTTPS listener is independent of the local daemon's port. */
export const DEFAULT_STUDIO_HTTPS_PORT = 9443

export function validHttpsPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 65535
}

export function parseHttpsPort(text: string): number | undefined {
  return /^[1-9]\d{0,4}$/.test(text) && validHttpsPort(Number(text)) ? Number(text) : undefined
}

export function httpsPortOf(url: string): number {
  return Number(new URL(url).port || 443)
}

export function serveArgs(daemonPort: number, httpsPort = DEFAULT_STUDIO_HTTPS_PORT): string[] {
  return ['serve', '--bg', '--https=' + httpsPort, String(daemonPort)]
}

// Older daemons ignore the requested port and can overwrite the default
// Tailscale route. Require their advertised command to name the listener.
export function supportsPrivateServe(command: string | null): boolean {
  return !!command && /^tailscale serve --bg --https=\d+ \d+$/.test(command)
}
