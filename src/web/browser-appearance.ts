import { isStandaloneBrowser } from '../renderer/utils/browser-session'
import type { ClientSettingsKey } from '../shared/constants/client-settings-keys'
import { readStored } from './browser-storage'

// Only presentation belongs here. In particular, never cache the daemon's
// settings response (providers, paths, etc.) or shadow device push choices.
const validators = {
  theme: value => value === 'system' || value === 'dark' || value === 'light',
  // The renderer checks its supported font presets and scale options.
  uiFont: value => typeof value === 'string',
  uiFontCustom: value => typeof value === 'string',
  uiScale: value => typeof value === 'number' && Number.isFinite(value),
  agentAvatars: value => value === 'orbital' || value === 'emoji',
  inAppNotificationsEnabled: value => typeof value === 'boolean',
} satisfies Partial<Record<ClientSettingsKey, (value: unknown) => boolean>>
type Appearance = Partial<Record<keyof typeof validators, unknown>>

function appearanceOnly(value: unknown): Appearance {
  if (!value || typeof value !== 'object') return {}
  const source = value as Record<string, unknown>
  const result: Appearance = {}
  for (const name of Object.keys(validators) as Array<keyof typeof validators>) {
    if (validators[name](source[name])) result[name] = source[name]
  }
  return result
}

/** The recovery identity survives session rotation. A new pairing on this
 * origin has a different identity and gets its own preferences. */
export function browserAppearance(recoveryScope: string) {
  const key = `adf.web.appearance.${recoveryScope}`
  const installed = isStandaloneBrowser()
  let requestedPersistence = false
  const saved = (): Appearance => {
    try { return appearanceOnly(readStored(localStorage, key, {})) }
    catch { return {} } // Even accessing localStorage can throw.
  }
  const read = () => ({ ...(installed ? { theme: 'system' } : {}), ...saved() })

  function save(patch: Appearance) {
    // Commit immediately, before the phone can suspend this page. Reread
    // first so an older tab keeps choices made in a different window.
    try {
      localStorage.setItem(key, JSON.stringify({ ...saved(), ...patch }))
    } catch {
      throw new Error('Studio could not save your appearance on this device. Check site storage permissions and available space.')
    }
    // Best effort. A refusal still leaves the normal durable origin store.
    if (installed && !requestedPersistence) {
      requestedPersistence = true
      try { void navigator.storage?.persist?.().catch(() => {}) } catch { /* unavailable */ }
    }
  }

  return {
    key,
    read,
    async set(value: unknown, send: (other: Record<string, unknown>) => Promise<{ success: boolean }>) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a settings object.')
      const patch = value as Record<string, unknown>
      const local = appearanceOnly(patch)
      if (!Object.keys(local).length) return send(patch)
      const other = { ...patch }
      for (const name of Object.keys(local)) delete other[name]
      if (Object.keys(other).length) {
        const result = await send(other)
        if (!result.success) return result
      }
      save(local)
      return { success: true }
    },
  }
}
