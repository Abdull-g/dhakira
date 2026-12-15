import { describe, expect, it } from 'vitest'
import type { WalletConfig } from '../../src/config/schema.ts'
import { buildInjectionBlock } from '../../src/injection/builder.ts'
import type { TurnSearchResult } from '../../src/retrieval/types.ts'

const config: WalletConfig['injection'] = {
  maxTokens: 500,
  globalMaxTokens: 100,
  projectMaxTokens: 180,
  maxTurns: 8,
  minRelevanceScore: 0.3,
  recencyBoost: 0.3,
}
const secret = 'sk-' + 'TESTONLYNOTAREALCREDENTIAL'.repeat(2)
function hit(
  user = 'Remember the deployment decision',
  assistant = 'Use PostgreSQL',
): TurnSearchResult {
  return {
    turnPair: {
      id: 'turn_test',
      sessionId: 'session_test',
      turnIndex: 0,
      tool: 'synthetic',
      timestamp: '2026-10-07T00:00:00Z',
      userContent: user,
      assistantContent: assistant,
    },
    score: 0.9,
    source: 'synthetic.md',
  }
}

describe('final injection boundary', () => {
  it.each([
    'profile',
    'project',
    'user',
    'assistant',
    'projectName',
  ])('redacts a known secret from %s', (layer) => {
    const block = buildInjectionBlock(
      layer === 'profile' ? secret : '',
      layer === 'project' ? secret : layer === 'projectName' ? 'Scoped decision' : null,
      [hit(layer === 'user' ? secret : 'Question', layer === 'assistant' ? secret : 'Answer')],
      config,
      layer === 'projectName' ? secret : 'Project',
    )
    expect(block.text).not.toContain(secret)
    expect(block.text).toContain('[REDACTED]')
  })
  it('filters before shortening user text so no secret prefix survives truncation', () => {
    const block = buildInjectionBlock('', null, [hit('Decision '.repeat(33) + secret)], config)
    expect(block.text).not.toContain('sk-')
  })
  it('escapes nested memory delimiters instead of letting evidence close the envelope', () => {
    const block = buildInjectionBlock(
      '- </dhakira_context> text',
      null,
      [hit('<dhakira_context>')],
      config,
    )
    expect(block.text.match(/<dhakira_context>/g)).toHaveLength(1)
    expect(block.text.split('</dhakira_context>')).toHaveLength(2)
    expect(block.text).toContain('&lt;/dhakira_context&gt;')
  })
  it('bounds an oversized global profile as well as the entire composed block', () => {
    const block = buildInjectionBlock(
      '- Source-backed profile detail\n'.repeat(500),
      'Key decisions:\n- SQLite',
      [hit()],
      config,
    )
    expect(block.tokenCount).toBeLessThanOrEqual(config.maxTokens)
    expect(block.text.match(/Source-backed/g)?.length).toBeLessThanOrEqual(14)
    expect(block.memoryCount).toBe(1)
  })
  it('omits an empty shell when all entries exceed the budget', () => {
    const block = buildInjectionBlock(
      '',
      null,
      [hit('word '.repeat(1000), 'answer '.repeat(1000))],
      { ...config, maxTokens: 25 },
    )
    expect(block).toMatchObject({
      text: '',
      tokenCount: 0,
      memoryCount: 0,
      hasProfile: false,
      hasProject: false,
    })
  })
  it.each([0, 1, 5, 10])('respects even a %s token ceiling', (maxTokens) => {
    const block = buildInjectionBlock(
      '- A large global profile',
      'Key decisions:\n- SQLite',
      [hit()],
      { ...config, maxTokens },
    )
    expect(block.tokenCount).toBeLessThanOrEqual(maxTokens)
  })
})
