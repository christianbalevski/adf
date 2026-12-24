import { scenarioTests } from '../harness/scenario-tests'
import { FILE_BATCH_SCENARIOS } from './scenarios'

/** One atomic multi-file write (the skill install path). */
scenarioTests('file-batch', FILE_BATCH_SCENARIOS)
