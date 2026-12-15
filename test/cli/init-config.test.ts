import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { generateConfigYaml } from '../../src/cli.ts'

const extractor = {
  envVar: 'OPENAI_API_KEY',
  name: 'OpenAI',
  provider: 'openai' as const,
  baseUrl: 'https://api.openai.com/v1',
  displayUrl: 'api.openai.com',
}

describe('init configuration generation', () => {
  it('preserves explicit external extractor consent in hooks-only onboarding', () => {
    const config = parse(generateConfigYaml([], [], false, false, extractor))
    expect(config.tools).toEqual([])
    expect(config.capture.pipelineVersion).toBe('v2')
    expect(config.extraction).toEqual({
      model: 'gpt-4o-mini',
      apiKey: 'env:OPENAI_API_KEY',
      baseUrl: extractor.baseUrl,
    })
  })
  it('does not enable external processing when the owner declined it', () => {
    const config = parse(generateConfigYaml([], [], false, false, null))
    expect(config.tools).toEqual([])
    expect(config.extraction).toBeUndefined()
  })
  it('keeps an opted-in proxy tool and extraction settings independent', () => {
    const config = parse(generateConfigYaml([extractor], [], false, false, null))
    expect(config.tools).toHaveLength(1)
    expect(config.extraction).toBeUndefined()
  })
  it('uses credential references, never environment secret values', () => {
    const configText = generateConfigYaml([], [], false, false, extractor)
    expect(configText).toContain('env:OPENAI_API_KEY')
    expect(parse(configText).extraction.model).toBe('gpt-4o-mini')
  })
})
