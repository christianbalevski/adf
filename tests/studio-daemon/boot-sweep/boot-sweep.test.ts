import { scenarioTests } from '../harness/scenario-tests'
import { bootEnvelopeSweepScenario } from './scenarios'

/** The boot envelope sweep: which agents it provisions and which it skips. */
scenarioTests('boot-sweep', [bootEnvelopeSweepScenario])
