import { parityCases } from '../harness/parity-cases'
import { bootEnvelopeSweepScenario } from './scenarios'

/** Parity: the boot envelope sweep (W5-G): which agents it provisions and which it skips. */
parityCases('boot-sweep', [bootEnvelopeSweepScenario])
