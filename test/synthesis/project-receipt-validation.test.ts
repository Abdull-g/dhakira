import { describe, expect, it } from 'vitest'
import {
  projectDocumentKey,
  projectDocumentReceipt,
  validProjectDocumentReceipt,
} from '../../src/synthesis/project-receipt.js'

describe('generator receipt applicability', () => {
  it('rejects valid project scope declared non-applicable', () => {
    expect(
      validProjectDocumentReceipt(projectDocumentReceipt('tag:a', 'not-applicable'), 'tag:a'),
    ).toBe(false)
  })
  it.each([
    'tag:a',
    'global',
    '',
  ])('rejects unproved NO_CHANGE from generator for %s', (projectId) => {
    expect(
      validProjectDocumentReceipt(
        {
          projectKey: projectDocumentKey(projectId),
          status: 'not-applicable',
          diagnosticCode: 'PROJECT_DOC_NO_CHANGE',
        },
        projectId,
      ),
    ).toBe(false)
  })
  it.each([
    'global',
    '',
    'too\nambiguous',
  ])('preserves genuinely non-applicable scope %s', (projectId) => {
    expect(
      validProjectDocumentReceipt(projectDocumentReceipt(projectId, 'not-applicable'), projectId),
    ).toBe(true)
  })
  it.each(['verified', 'verified-empty'] as const)('preserves actual scoped %s proof', (status) => {
    expect(validProjectDocumentReceipt(projectDocumentReceipt('tag:a', status), 'tag:a')).toBe(true)
    expect(validProjectDocumentReceipt(projectDocumentReceipt('global', status), 'global')).toBe(
      false,
    )
  })
})
