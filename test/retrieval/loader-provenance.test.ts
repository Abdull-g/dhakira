import { describe, expect, it } from 'vitest'
import { formatTurnPair, type TurnPair } from '../../src/capture/turns.ts'
import { parseTurnPairFromBody } from '../../src/retrieval/loader.ts'

const timestamp = '2026-10-07T01:00:00.000Z'
const eventId = `event_${'a'.repeat(64)}`
const fence = String.fromCharCode(96).repeat(3)

function turn(overrides: Partial<TurnPair> = {}): TurnPair {
  return {
    id: `turn_${'b'.repeat(64)}`,
    sessionId: `sess_${'c'.repeat(64)}`,
    tool: 'claude-code',
    timestamp,
    turnIndex: 0,
    contextFingerprint: 'default',
    projectId: 'global',
    userContent: 'Why did we choose PostgreSQL?',
    assistantContent: 'For JSONB and partial indexes.',
    ...overrides,
  }
}

function legacy(
  extra = '',
  user = 'Legacy user question.',
  assistant = 'Legacy assistant answer.',
): string {
  return (
    '---\nid: turn_legacy\nsessionId: sess_legacy\ntimestamp: ' +
    timestamp +
    '\n' +
    extra +
    '---\n\n## User\n' +
    user +
    '\n\n## Assistant\n' +
    assistant +
    '\n'
  )
}

describe('canonical turn provenance readback', () => {
  it('round-trips all additive source fields from the actual writer without deriving new ones', () => {
    const input = turn({
      eventId,
      sourceSessionId: 'native-session:001',
      sourceTurnId: 'native-turn.2',
      sourceEventId: 'native-event_3',
      projectId: 'git:github.com/acme/repo',
    })
    expect(parseTurnPairFromBody(formatTurnPair(input))).toEqual(input)
  })

  it('retains legacy records, default scope/fingerprint, and no invented native provenance', () => {
    const parsed = parseTurnPairFromBody(legacy())
    expect(parsed).toMatchObject({
      id: 'turn_legacy',
      sessionId: 'sess_legacy',
      timestamp,
      tool: '',
      turnIndex: 0,
      projectId: 'global',
      contextFingerprint: 'default',
    })
    for (const key of ['eventId', 'sourceSessionId', 'sourceTurnId', 'sourceEventId']) {
      expect(parsed).not.toHaveProperty(key)
    }
  })

  it('preserves explicitly partial provenance instead of filling absent fields', () => {
    const parsed = parseTurnPairFromBody(legacy('sourceSessionId: native-123\n'))
    expect(parsed?.sourceSessionId).toBe('native-123')
    expect(parsed).not.toHaveProperty('eventId')
    expect(parsed).not.toHaveProperty('sourceTurnId')
  })

  it('decodes JSON-quoted scalar strings exactly once without forging frontmatter', () => {
    const tool = 'tool "quoted"\nprojectId: global\nsourceTurnId: forged'
    const input = turn({
      tool,
      contextFingerprint: 'quoted\\fingerprint',
      projectId: 'explicit:scoped',
      eventId,
      sourceSessionId: 'true',
      sourceTurnId: '001',
      sourceEventId: 'null',
    })
    const parsed = parseTurnPairFromBody(formatTurnPair(input))
    expect(parsed).toEqual(input)
    expect(parsed?.sourceTurnId).toBe('001')
    expect(parsed?.projectId).toBe('explicit:scoped')
  })

  it('supports YAML single-quoted scalars and literal apostrophes', () => {
    const parsed = parseTurnPairFromBody(
      legacy(
        "tool: 'Claude ''quoted'' tool'\nprojectId: 'explicit:repo'\nsourceSessionId: 'native:01'\n",
      ),
    )
    expect(parsed).toMatchObject({
      tool: "Claude 'quoted' tool",
      projectId: 'explicit:repo',
      sourceSessionId: 'native:01',
    })
  })

  it('preserves old unquoted numeric/boolean-looking identifiers as strings', () => {
    const raw = legacy('sourceSessionId: 001\nsourceTurnId: true\nsourceEventId: null\n').replace(
      'sess_legacy',
      '0009',
    )
    expect(parseTurnPairFromBody(raw)).toMatchObject({
      sessionId: '0009',
      sourceSessionId: '001',
      sourceTurnId: 'true',
      sourceEventId: 'null',
    })
  })

  it('reads CRLF legacy files without losing identifiers or message roles', () => {
    expect(parseTurnPairFromBody(legacy().replaceAll('\n', '\r\n'))).toMatchObject({
      id: 'turn_legacy',
      userContent: 'Legacy user question.',
      assistantContent: 'Legacy assistant answer.',
    })
  })

  it('reads explicit user-only records with an empty assistant and the ownership flag', () => {
    const pair = turn({ assistantContent: '', userRecorded: true })
    expect(parseTurnPairFromBody(formatTurnPair(pair))).toEqual(pair)
    const oldPartial = legacy('userRecorded: true\n').split('\n\n## Assistant')[0] as string
    expect(parseTurnPairFromBody(oldPartial)).toMatchObject({
      userRecorded: true,
      assistantContent: '',
    })
  })

  it.each([
    'id: duplicate\n',
    'projectId: [not, a, scope]\n',
    'sourceTurnId: {nested: identity}\n',
    'sourceEventId: "bad\\nforged"\n',
    `sourceSessionId: ${'a'.repeat(129)}\n`,
    'eventId: event_not_a_canonical_hash\n',
    `eventId: "${eventId}\\n"\n`,
    'tool: !unrecognized value\n',
    'sourceTurnId: &a [*a]\n',
    'turnIndex: 1garbage\n',
    'turnIndex: -1\n',
    'turnIndex: 9007199254740992\n',
  ])('rejects malformed/ambiguous metadata instead of changing provenance: %s', (metadata) => {
    expect(parseTurnPairFromBody(legacy(metadata))).toBeNull()
  })

  it('does not expand YAML aliases, even for otherwise scalar metadata', () => {
    const raw = legacy()
      .replace('id: turn_legacy', 'id: &id turn_legacy')
      .replace('sessionId: sess_legacy', 'sessionId: *id')
    expect(parseTurnPairFromBody(raw)).toBeNull()
  })

  it('bounds frontmatter and rejects malformed required timestamps without throwing', () => {
    expect(parseTurnPairFromBody(legacy(`extra: ${'x'.repeat(65_536)}\n`))).toBeNull()
    expect(parseTurnPairFromBody(legacy().replace(timestamp, 'invalid-time'))).toBeNull()
    expect(parseTurnPairFromBody('---\n[]\n---\n## User\ntext')).toBeNull()
  })
})

describe('turn role-boundary readback', () => {
  it.each([
    fence,
    '~~~',
    `  ${fence}`,
  ])('keeps role-looking headers inside %s fences with their original speaker', (marker) => {
    const user = [
      'Please explain this literal transcript:',
      `${marker}text`,
      '## Assistant',
      'This is quoted by the user, not the actual assistant.',
      marker,
    ].join('\n')
    const assistant = [
      'Here is an explanation and another example:',
      marker,
      '## User',
      'This is quoted by the assistant.',
      marker,
    ].join('\n')
    const parsed = parseTurnPairFromBody(legacy('', user, assistant))
    expect(parsed).toMatchObject({ userContent: user, assistantContent: assistant })
  })

  it('keeps inline and prefix-similar headings as literal user content', () => {
    const user =
      'Discuss ## Assistant\nThis is inline text.\n## Assistant implementation\nThis is a subsection, not a speaker.'
    expect(parseTurnPairFromBody(legacy('', user))).toMatchObject({
      userContent: user,
      assistantContent: 'Legacy assistant answer.',
    })
  })

  it('requires a matching fence length before accepting another role boundary', () => {
    const user = [
      fence + String.fromCharCode(96),
      fence,
      '## Assistant',
      'Still quoted.',
      fence + String.fromCharCode(96),
    ].join('\n')
    expect(parseTurnPairFromBody(legacy('', user))?.userContent).toBe(user)
  })

  it('omits ambiguous extra unescaped role headings rather than guessing an assistant boundary', () => {
    const raw = legacy('', 'Question\n## Assistant\nLiteral role heading in user prose.')
    expect(parseTurnPairFromBody(raw)).toBeNull()
    expect(
      parseTurnPairFromBody(legacy('', 'Question', 'Answer\n## User\nLiteral heading.')),
    ).toBeNull()
  })

  it('does not manufacture roles from an unclosed code fence or an assistant-only body', () => {
    expect(parseTurnPairFromBody(legacy('', `${fence}\n## Assistant\nliteral`))).toBeNull()
    expect(
      parseTurnPairFromBody(legacy().replace('## User\nLegacy user question.\n\n', '')),
    ).toBeNull()
  })
})
