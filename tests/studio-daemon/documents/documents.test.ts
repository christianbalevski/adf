import { scenarioTests } from '../harness/scenario-tests'
import { DOCUMENT_SCENARIOS } from './scenarios'

/**
 * Files, documents, agent runtime, review and templates. Studio holds every
 * open file as a document of its client session, so it reads files whether
 * their agent runs or not.
 */
scenarioTests('documents', DOCUMENT_SCENARIOS)
