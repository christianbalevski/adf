import { scenarioTests } from '../harness/scenario-tests'
import { QUEUE_SCENARIOS } from './scenarios'

/**
 * A queued message across an agent switch (each loop's own turn end in the
 * background, the loop states a re-attach answers), and a failed send.
 */
scenarioTests('message queue', QUEUE_SCENARIOS)
