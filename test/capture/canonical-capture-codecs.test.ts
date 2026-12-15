import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { CapturePlan, CapturePlanInput } from '../../src/capture/canonical-capture-codecs.js'
import * as codecs from '../../src/capture/canonical-capture-codecs.js'

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const eventId = 'event_' + 'a'.repeat(32)
const turnId = 'turn_' + 'b'.repeat(32)
const archiveId = 'conv_' + 'c'.repeat(32)
const timestamp = '2026-10-30T09:00:00.000+03:00'
function input(): CapturePlanInput {
  const content = (id: string) =>
    [
      '---',
      'id: ' + id,
      'captureLedger: 1',
      'eventId: ' + eventId,
      'projectId: explicit:codec-test',
      'tool: fixture',
      'timestamp: ' + timestamp,
      'sessionId: internal-session',
      'turnIndex: 7',
      'sourceSessionId: native:session',
      'sourceTurnId: native:turn',
      '---',
      '',
      '## User',
      'Prefer local storage.',
      '',
      '## Assistant',
      'Keep the original provenance.',
      '',
    ].join('\n')
  return {
    eventId,
    requestDigest: hash('synthetic request'),
    tool: 'fixture',
    projectId: 'explicit:codec-test',
    timestamp,
    policyRevision: null,
    sourceSessionId: 'native:session',
    sourceTurnId: 'native:turn',
    intent: { index: true, extract: false },
    outputs: [
      {
        kind: 'archive',
        id: archiveId,
        path: 'conversations/events/' + archiveId + '.md',
        content: content(archiveId),
      },
      {
        kind: 'turn',
        id: turnId,
        path: 'turns/events/' + turnId + '.md',
        content: content(turnId),
      },
    ],
  }
}
const planBytes = (plan: CapturePlan) => Buffer.from(JSON.stringify(plan) + '\n')
function saved() {
  return codecs.parseCapturePlanRecord(planBytes(codecs.createCapturePlan(input())), eventId)
}
function marker(plan: CapturePlan, planHash: string) {
  return {
    schemaVersion: 1,
    eventId: plan.eventId,
    planHash,
    outputs: plan.outputs.map(({ kind, id, path, sha256, bytes }) => ({
      kind,
      id,
      path,
      sha256,
      bytes,
    })),
  }
}
function caught(work: () => unknown): unknown {
  try {
    work()
  } catch (error) {
    return error
  }
  throw new Error('expected synthetic failure')
}
function fixed(work: () => unknown, code: string) {
  const error = caught(work)
  expect(error).toMatchObject({ message: code, code })
  expect(error).not.toHaveProperty('cause')
  return error
}

describe('shared canonical capture codecs, without native entrypoints', () => {
  it('roundtrips exact frozen plan bytes, hashes, output order and offset provenance', () => {
    const source = input()
    const before = JSON.stringify(source)
    const plan = codecs.createCapturePlan(source)
    const bytes = planBytes(plan)
    expect(codecs.parseCapturePlanRecord(bytes, eventId)).toEqual({ plan, hash: hash(bytes) })
    expect(plan.timestamp).toBe(timestamp)
    expect(plan.sourceSessionId).toBe('native:session')
    expect(plan.sourceEventId).toBeUndefined()
    expect(plan.outputs.map((o) => o.id)).toEqual([archiveId, turnId])
    for (const output of plan.outputs) {
      expect(output.sha256).toBe(hash(output.content))
      expect(output.bytes).toBe(Buffer.byteLength(output.content))
      expect(Object.isFrozen(output)).toBe(true)
    }
    expect(Object.isFrozen(plan)).toBe(true)
    expect(Object.isFrozen(plan.outputs)).toBe(true)
    expect(Object.isFrozen(plan.intent)).toBe(true)
    expect(JSON.stringify(source)).toBe(before)
  })

  it('requires exact canonical marker bytes, original plan hash and ordered output references', () => {
    const record = saved()
    const value = marker(record.plan, record.hash)
    const bytes = Buffer.from(JSON.stringify(value) + '\n')
    expect(codecs.validateCaptureMarkerBytes(bytes, record)).toBe(true)
    const variants = [
      { ...value, planHash: 'f'.repeat(64) },
      { ...value, outputs: [...value.outputs].reverse() },
      { ...value, outputs: value.outputs.slice(1) },
      {
        ...value,
        outputs: [{ ...value.outputs[0], bytes: value.outputs[0].bytes + 1 }, value.outputs[1]],
      },
      { ...value, extra: 'synthetic' },
    ]
    for (const variant of variants)
      fixed(
        () =>
          codecs.validateCaptureMarkerBytes(Buffer.from(JSON.stringify(variant) + '\n'), record),
        'capture_marker_corrupt',
      )
    fixed(
      () => codecs.validateCaptureMarkerBytes(bytes.subarray(0, bytes.length - 1), record),
      'capture_marker_corrupt',
    )
    fixed(
      () =>
        codecs.validateCaptureMarkerBytes(
          Buffer.from('{"schemaVersion":1,' + JSON.stringify(value).slice(1) + '\n'),
          record,
        ),
      'capture_marker_corrupt',
    )
  })

  it('distinguishes missing permitted output from required missing or byte/hash mismatch', () => {
    const output = saved().plan.outputs[1]
    const bytes = Buffer.from(output.content)
    expect(codecs.validateCaptureOutputBytes(bytes, output, false)).toBe(true)
    expect(codecs.validateCaptureOutputBytes(null, output, true)).toBe(false)
    fixed(() => codecs.validateCaptureOutputBytes(null, output, false), 'capture_output_missing')
    fixed(
      () =>
        codecs.validateCaptureOutputBytes(Buffer.concat([bytes, Buffer.from('x')]), output, true),
      'capture_output_mismatch',
    )
    const changed = Buffer.from(bytes)
    changed[changed.length - 2] ^= 1
    fixed(
      () => codecs.validateCaptureOutputBytes(changed, output, false),
      'capture_output_mismatch',
    )
  })

  it('preserves identifier normalization and rejects invalid path, calendar, metadata and source identity', () => {
    expect(codecs.canonicalCaptureId(eventId, 'event')).toBe(eventId)
    expect(codecs.normalizeSourceId(' native:session ')).toBe('native:session')
    expect(codecs.normalizeSourceId('../outside')).toBeUndefined()
    expect(() => codecs.canonicalCaptureId(turnId, 'conv')).toThrow(
      'Invalid canonical capture identifier',
    )
    const variants = [
      { ...input(), eventId: eventId + '\n' },
      { ...input(), timestamp: '2026-02-31T00:00:00Z' },
      { ...input(), projectId: '../scope' },
      { ...input(), sourceSessionId: ' padded ' },
      { ...input(), outputs: [{ ...input().outputs[0], path: '../outside.md' }] },
      {
        ...input(),
        outputs: [
          {
            ...input().outputs[0],
            content: input().outputs[0].content.replace('tool: fixture', 'tool: other'),
          },
        ],
      },
      { ...input(), outputs: [input().outputs[0], input().outputs[0]] },
    ]
    for (const variant of variants)
      fixed(() => codecs.createCapturePlan(variant), 'capture_invalid_plan')
  })

  it('rejects noncanonical JSON, bad UTF8, unknown fields, oversized plans and output limits', () => {
    const plan = codecs.createCapturePlan(input())
    for (const bytes of [
      Buffer.from('{invalid'),
      Buffer.from([0xff]),
      Buffer.from(JSON.stringify(plan)),
      Buffer.from(JSON.stringify(plan, null, 2) + '\n'),
      Buffer.from('{"schemaVersion":1,' + JSON.stringify(plan).slice(1) + '\n'),
      Buffer.from(JSON.stringify({ ...plan, unknown: true }) + '\n'),
      Buffer.from(
        JSON.stringify({ ...plan, outputs: [{ ...plan.outputs[0], sha256: '0'.repeat(64) }] }) +
          '\n',
      ),
    ])
      fixed(() => codecs.parseCapturePlanRecord(bytes, eventId), 'capture_plan_corrupt')
    fixed(
      () => codecs.parseCapturePlanRecord(Buffer.alloc(codecs.MAX_PLAN_BYTES + 1), eventId),
      'capture_file_too_large',
    )
    fixed(
      () => codecs.validateCaptureMarkerBytes(Buffer.alloc(codecs.MAX_MARKER_BYTES + 1), saved()),
      'capture_file_too_large',
    )
    fixed(
      () =>
        codecs.createCapturePlan({
          ...input(),
          outputs: Array.from({ length: codecs.MAX_CAPTURE_OUTPUTS + 1 }, () => input().outputs[0]),
        }),
      'capture_invalid_plan',
    )
    const base = input().outputs[0]
    const exact =
      base.content + 'x'.repeat(codecs.MAX_CAPTURE_OUTPUT_BYTES - Buffer.byteLength(base.content))
    expect(
      codecs.createCapturePlan({ ...input(), outputs: [{ ...base, content: exact }] }).outputs[0]
        .bytes,
    ).toBe(codecs.MAX_CAPTURE_OUTPUT_BYTES)
    fixed(
      () => codecs.createCapturePlan({ ...input(), outputs: [{ ...base, content: exact + 'x' }] }),
      'capture_invalid_plan',
    )
    fixed(
      () =>
        codecs.createCapturePlan({
          ...input(),
          outputs: [{ ...base, content: base.content + '\ud800' }],
        }),
      'capture_invalid_plan',
    )
  })

  it('treats fenced role headings literally and rejects an unclosed fence', () => {
    const body = '## User\nQuestion\n~~~txt\n## Assistant\nnot a role\n~~~\n## Assistant\nAnswer'
    expect(codecs.readRoleSections(body)).toEqual([
      { role: 'User', content: 'Question\n~~~txt\n## Assistant\nnot a role\n~~~' },
      { role: 'Assistant', content: 'Answer' },
    ])
    expect(codecs.readRoleSections('## User\n' + '\x60'.repeat(3) + '\n## Assistant\n')).toBeNull()
    expect(codecs.readRoleSections('## User extra\nnot a role')).toEqual([])
    expect(codecs.readRoleSections('## System\r\nPolicy\r\n## User\r\nQ')).toEqual([
      { role: 'System', content: 'Policy' },
      { role: 'User', content: 'Q' },
    ])
  })

  it('preserves legacy defaults and ledger metadata while rejecting ambiguous turns', () => {
    const body = input().outputs[1].content
    expect(codecs.parseTurnPairFromBody(body)).toMatchObject({
      id: turnId,
      sessionId: 'internal-session',
      timestamp,
      turnIndex: 7,
      captureLedger: 1,
      eventId,
      sourceSessionId: 'native:session',
      sourceTurnId: 'native:turn',
      projectId: 'explicit:codec-test',
      contextFingerprint: 'default',
    })
    const legacy =
      '---\nid: 123\nsessionId: false\ntimestamp: 2026-10-30T00:00:00Z\n---\n## User\nOnly user'
    expect(codecs.parseTurnPairFromBody(legacy)).toEqual({
      id: '123',
      sessionId: 'false',
      timestamp: '2026-10-30T00:00:00Z',
      turnIndex: 0,
      tool: '',
      projectId: 'global',
      contextFingerprint: 'default',
      userContent: 'Only user',
      assistantContent: '',
    })
    for (const bad of [
      body.replace('captureLedger: 1', 'captureLedger: 2'),
      body.replace('sourceTurnId: native:turn', 'sourceTurnId: ../bad'),
      body.replace('turnIndex: 7', 'turnIndex: 1.5'),
      body.replace('sessionId: internal-session', 'sessionId: [bad]'),
      body.replace('sessionId: internal-session', 'sessionId: one\nsessionId: two'),
      body + '\n## User\nthird role',
      body.replace('## User', '## System'),
    ])
      expect(codecs.parseTurnPairFromBody(bad)).toBeNull()
  })

  it('recognizes private codec failures without trusting spoofed errors or exposing a mint', () => {
    const trusted = fixed(
      () => codecs.parseCapturePlanRecord(Buffer.from('bad'), eventId),
      'capture_plan_corrupt',
    )
    expect(codecs.isCaptureCodecError(trusted)).toBe(true)
    expect(codecs.isCaptureCodecError(trusted)).toBe(true)
    const spoofed = Object.assign(new Error('untrusted synthetic body'), {
      code: 'capture_plan_corrupt',
    })
    expect(codecs.isCaptureCodecError(spoofed)).toBe(false)
    let read = false
    const getter = new Error('untrusted synthetic body')
    Object.defineProperty(getter, 'code', {
      get() {
        read = true
        return 'capture_plan_corrupt'
      },
    })
    expect(codecs.isCaptureCodecError(getter)).toBe(false)
    expect(read).toBe(false)
    expect(codecs.isCaptureCodecError({ code: 'capture_plan_corrupt' })).toBe(false)
    expect(codecs.isCaptureCodecError(null)).toBe(false)
    for (const name of ['failure', 'fail', 'ledgerErrors']) expect(codecs).not.toHaveProperty(name)
    // Existing createCapturePlan used failure(), not the private fail()/WeakSet route.
    const created = fixed(
      () => codecs.createCapturePlan(null as unknown as CapturePlanInput),
      'capture_invalid_plan',
    )
    expect(codecs.isCaptureCodecError(created)).toBe(false)
    const hostile = {
      get eventId() {
        throw spoofed
      },
    }
    fixed(
      () => codecs.createCapturePlan(hostile as unknown as CapturePlanInput),
      'capture_invalid_plan',
    )
    const malformedYaml = input()
    malformedYaml.outputs[0].content = malformedYaml.outputs[0].content.replace(
      'tool: fixture',
      'tool: [SYNTHETIC_SECRET',
    )
    fixed(() => codecs.createCapturePlan(malformedYaml), 'capture_invalid_plan')
    expect(process.env.LOG_STREAM).toBeUndefined()
    expect(process.env.LOG_TOKENS).toBeUndefined()
  })
})
