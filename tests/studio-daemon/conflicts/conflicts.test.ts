import { scenarioTests } from '../harness/scenario-tests'
import { CONFLICT_SCENARIOS } from './scenarios'

/** Multi-client write conflicts: the refusal and the Keep-mine save. */
scenarioTests('conflicts', CONFLICT_SCENARIOS)
