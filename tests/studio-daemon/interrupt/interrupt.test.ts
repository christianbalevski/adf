import { scenarioTests } from '../harness/scenario-tests'
import { INTERRUPT_SCENARIOS } from './scenarios'

/**
 * Parity: the composer's Stop (the turn interrupt) answers and pushes.
 */
scenarioTests('turn interrupt', INTERRUPT_SCENARIOS)
