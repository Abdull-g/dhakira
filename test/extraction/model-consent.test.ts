import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QMDStore } from '@tobilu/qmd'
import { describe, expect, it, vi } from 'vitest'
import { parse } from 'yaml'
import { generateConfigYaml } from '../../src/cli.js'
import { getDefaults } from '../../src/config/defaults.js'
import { resolveExtractor } from '../../src/extraction/extract.js'
import { LocalLLMExtractor } from '../../src/extraction/local-extractor.js'

import { runExtraction } from '../../src/extraction/runner.js'

const defaults = getDefaults().extraction

describe('fact extraction is a choice, not a side effect of search or sharing', () => {
  it('does not persist manual extraction requests or run follow-up when disabled', async () => {
    const wallet = await mkdtemp(join(tmpdir(), 'manual-extraction-'))
    try {
      const result = await runExtraction(wallet, {} as QMDStore, defaults)
      expect(result).toMatchObject({ ok: false, error: { message: 'Fact extraction is off.' } })
      expect(await readdir(wallet)).toEqual([])
    } finally {
      await rm(wallet, { recursive: true, force: true })
    }
  })
  it('does not select a model without consent', () => {
    expect(() => resolveExtractor(defaults)).toThrow()
  })
  it.each([
    ' env:MISSING',
    'env: KEY',
    'env:INVALID KEY',
    'ENV:MISSING',
  ])('does not mistake a malformed credential reference for a literal external key: %s', (apiKey) =>
    expect(() => resolveExtractor({ ...defaults, apiKey })).toThrow())
  it('never treats missing cloud credentials as permission to download a model', () => {
    vi.stubEnv('DHAKIRA_MISSING_EXTRACTOR', undefined)
    try {
      const config = { ...defaults, apiKey: 'env:DHAKIRA_MISSING_EXTRACTOR' }
      expect(() => resolveExtractor(config)).toThrow()
      expect(() => resolveExtractor({ ...config, local: true })).toThrow()
    } finally {
      vi.unstubAllEnvs()
    }
  })
  it('persists only explicit local consent and keeps it separate from proxy setup', () => {
    const local = parse(generateConfigYaml([], [], false, false, null, true))
    expect(local.extraction).toEqual({ local: true })
    expect(resolveExtractor({ ...defaults, ...local.extraction })).toBeInstanceOf(LocalLLMExtractor)
    expect(local.tools).toEqual([])
  })
})
