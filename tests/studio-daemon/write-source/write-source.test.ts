import { scenarioTests } from '../harness/scenario-tests'
import { WRITE_SOURCE_SCENARIOS } from './scenarios'

/** The origin of Studio's own writes, as a source-filtered trigger sees it. */
scenarioTests('write-source', WRITE_SOURCE_SCENARIOS)
