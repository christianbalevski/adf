import { scenarioTests } from '../harness/scenario-tests'
import { IDENTITY_SCENARIOS } from './scenarios'

/**
 * Owner identity and an agent's keystore. The seed phrase is revealed from the
 * shared keychain entry; stored values reach the Identity panel through the
 * daemon's local-only reveal route.
 */
scenarioTests('identity', IDENTITY_SCENARIOS)
