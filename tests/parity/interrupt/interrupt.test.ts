import { parityCases } from '../harness/parity-cases'
import { INTERRUPT_SCENARIOS } from './scenarios'

/**
 * Parity: the composer's Stop (the turn interrupt) answers and pushes.
 */
parityCases('turn interrupt', INTERRUPT_SCENARIOS)
