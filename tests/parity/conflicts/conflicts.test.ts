import { parityCases } from '../harness/parity-cases'
import { CONFLICT_SCENARIOS } from './scenarios'

/**
 * Parity: multi-client write conflicts (tracker W3-F). The refusal and
 * the Keep-mine save.
 */
parityCases('conflicts', CONFLICT_SCENARIOS)
