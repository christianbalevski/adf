import { scenarioTests } from '../harness/scenario-tests'
import { CONFLICT_SCENARIOS } from './scenarios'

/**
 * Parity: multi-client write conflicts (tracker W3-F). The refusal and
 * the Keep-mine save.
 */
scenarioTests('conflicts', CONFLICT_SCENARIOS)
