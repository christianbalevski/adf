import { scenarioTests } from '../harness/scenario-tests'
import { INTERRUPT_SCENARIOS } from './scenarios'

/** The composer's Stop: the turn interrupt. */
scenarioTests('turn interrupt', INTERRUPT_SCENARIOS)
