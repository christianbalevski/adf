import { parityCases } from '../harness/parity-cases'
import { SETTINGS_SCENARIOS } from './scenarios'

/**
 * Parity: settings, providers and subscription sign-in (tracker W3-B).
 * Provider add/edit with redacted keys round-trips: Studio reads
 * `__redacted__` and writes it back, and the persisted keys stay as they were.
 */
parityCases('settings', SETTINGS_SCENARIOS)
