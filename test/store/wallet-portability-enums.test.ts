import { describe, expect, it } from 'vitest'
import { PortabilityRefusal, parseSourcePrivacy } from '../../src/store/wallet-portability.js'

const bytes = (raw: string) => new TextEncoder().encode(raw)
describe('K3 primitive config enums (pure, no runtime import)', () => {
  it.each([
    'capture:\n  pipelineVersion: [v1]\n',
    'tools:\n - provider: [openai]\n',
  ])('rejects singleton array enum %s', (raw) => {
    expect(() => parseSourcePrivacy(bytes(raw))).toThrow(PortabilityRefusal)
  })
  it.each(['v1', 'v2'])('accepts primitive pipeline %s', (value) => {
    expect(parseSourcePrivacy(bytes('capture:\n  pipelineVersion: ' + value + '\n'))).toEqual({
      incognito: false,
    })
  })
  it.each(['openai', 'anthropic'])('accepts primitive provider %s', (value) => {
    expect(parseSourcePrivacy(bytes('tools:\n - provider: ' + value + '\n'))).toEqual({
      incognito: false,
    })
  })
  it.each([
    'capture:\n  pipelineVersion: 1\n',
    'tools:\n - provider: true\n',
    'capture:\n  pipelineVersion: future\n',
    'tools:\n - provider: future\n',
    'incognito: [true]\n',
    'ownerPrivacyStatus: enrolled\n',
    'ownerPrivacy: {}\n',
    'capture:\n  futureGrant: true\n',
  ])('preserves strict privacy and unknown-field rejection %s', (raw) => {
    expect(() => parseSourcePrivacy(bytes(raw))).toThrow(PortabilityRefusal)
  })
  it('preserves valid privacy and absent-config defaults', () => {
    expect(parseSourcePrivacy(null)).toEqual({ incognito: false })
    expect(parseSourcePrivacy(bytes('incognito: true\n'))).toEqual({ incognito: true })
  })
})
