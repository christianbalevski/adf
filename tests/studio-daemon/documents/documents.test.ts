import { scenarioTests } from '../harness/scenario-tests'
import { DOCUMENT_SCENARIOS } from './scenarios'

/**
 * Parity: files, documents, agent runtime, review and templates (tracker
 * W3-A). Studio holds every open file as a document of its client session
 * (W2-B, W2-C2), so it reads files whether their agent runs or not.
 */
scenarioTests('documents', DOCUMENT_SCENARIOS)
