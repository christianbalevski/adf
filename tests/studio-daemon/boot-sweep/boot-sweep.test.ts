import { scenarioTests } from '../harness/scenario-tests'
import { bootEnvelopeSweepScenario } from './scenarios'

/** Parity: the boot envelope sweep (W5-G): which agents it provisions and which it skips. */
scenarioTests('boot-sweep', [bootEnvelopeSweepScenario])
