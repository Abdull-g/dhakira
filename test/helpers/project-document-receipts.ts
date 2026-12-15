// Explicit publication-boundary fake for runner/lineage orchestration tests.
// This is NOT filesystem proof; actual-file receipt tests exercise the real API.
import type { WalletConfig } from '../../src/config/schema.js'
import { isVerifiedProject } from '../../src/store/policy.js'
import {
  PROJECT_DOCUMENT_BATCH_SIZE,
  type ProjectDocumentBatch,
  projectDocumentReceipt,
} from '../../src/synthesis/project-receipt.js'

export async function syntheticProjectDocumentBatch(
  _wallet: string,
  _config: WalletConfig['extraction'],
  ids: Iterable<string>,
): Promise<ProjectDocumentBatch> {
  const projects = [...ids]
  if (projects.length > PROJECT_DOCUMENT_BATCH_SIZE)
    throw new Error('Unbounded document fixture call')
  return {
    version: 1,
    status: 'complete',
    consumedInputs: projects.length,
    nextInputOffset: null,
    results: [...new Set(projects)].map((id) =>
      projectDocumentReceipt(id, isVerifiedProject(id) ? 'verified-empty' : 'not-applicable'),
    ),
  }
}
