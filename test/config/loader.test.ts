import { homedir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { loadConfig } from '../../src/config/loader.ts'

// Parser-only fixtures emulate the bounded handle API. Real FileHandle and
// privacy corruption controls are covered in privacy-enforcement.test.ts.
vi.mock('node:fs/promises', () => {
  const readFile = vi.fn()
  const stat = (size: number) => ({
    isFile: () => true,
    isSymbolicLink: () => false,
    nlink: 1,
    size,
    dev: 1,
    ino: 1,
    mtimeMs: 1,
    ctimeMs: 1,
  })
  return {
    readFile,
    lstat: vi.fn(async () => stat(Buffer.byteLength(await readFile()))),
    open: vi.fn(async () => {
      const bytes = Buffer.from(await readFile())
      return {
        stat: async () => stat(bytes.length),
        read: async (buffer: Buffer, offset: number, length: number, position: number) => ({
          bytesRead: bytes.copy(buffer, offset, position, position + length),
        }),
        close: vi.fn(async () => {}),
      }
    }),
  }
})

const fsMock = await import('node:fs/promises')

const VALID_YAML = `
walletDir: /custom/wallet
proxy:
  port: 4200
  host: 0.0.0.0
dashboard:
  port: 4201
  host: 0.0.0.0
tools:
  - name: cursor
    provider: openai
    apiKey: sk-literal-key
    baseUrl: https://api.openai.com/v1
capture:
  pipelineVersion: v2
  debug: true
extraction:
  schedule: "0 3 * * *"
  model: gpt-4o
  apiKey: sk-extract-key
  baseUrl: https://api.openai.com/v1
injection:
  maxTokens: 1000
  minRelevanceScore: 0.5
  recencyBoost: 0.2
  maxTurns: 6
incognito: true
`

describe('loadConfig', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('when config file exists', () => {
    it('should return ok: true with parsed config', async () => {
      vi.mocked(fsMock.readFile).mockResolvedValue(VALID_YAML as never)
      const result = await loadConfig('/custom/wallet')
      expect(result.ok).toBe(true)
    })

    it('should parse walletDir from YAML', async () => {
      vi.mocked(fsMock.readFile).mockResolvedValue(VALID_YAML as never)
      const result = await loadConfig()
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.value.walletDir).toBe('/custom/wallet')
    })

    it('should parse proxy port and host', async () => {
      vi.mocked(fsMock.readFile).mockResolvedValue(VALID_YAML as never)
      const result = await loadConfig()
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.value.proxy.port).toBe(4200)
      expect(result.value.proxy.host).toBe('0.0.0.0')
    })

    it('should parse dashboard port and host', async () => {
      vi.mocked(fsMock.readFile).mockResolvedValue(VALID_YAML as never)
      const result = await loadConfig()
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.value.dashboard.port).toBe(4201)
    })

    it('should parse tools array with correct shape', async () => {
      vi.mocked(fsMock.readFile).mockResolvedValue(VALID_YAML as never)
      const result = await loadConfig()
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.value.tools).toHaveLength(1)
      const tool = result.value.tools[0]
      expect(tool?.name).toBe('cursor')
      expect(tool?.provider).toBe('openai')
      expect(tool?.baseUrl).toBe('https://api.openai.com/v1')
    })

    it('should parse injection settings', async () => {
      vi.mocked(fsMock.readFile).mockResolvedValue(VALID_YAML as never)
      const result = await loadConfig()
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.value.injection.maxTokens).toBe(1000)
      expect(result.value.injection.minRelevanceScore).toBe(0.5)
      expect(result.value.injection.recencyBoost).toBe(0.2)
      expect(result.value.injection.maxTurns).toBe(6)
    })

    it('should parse capture settings', async () => {
      vi.mocked(fsMock.readFile).mockResolvedValue(VALID_YAML as never)
      const result = await loadConfig()
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.value.capture.pipelineVersion).toBe('v2')
      expect(result.value.capture.debug).toBe(true)
    })

    it('retrieval.modelsResident defaults to true and can be switched off (D2)', async () => {
      vi.mocked(fsMock.readFile).mockResolvedValue(VALID_YAML as never)
      const withDefault = await loadConfig()
      expect(withDefault.ok && withDefault.value.retrieval.modelsResident).toBe(true)

      vi.mocked(fsMock.readFile).mockResolvedValue(
        `${VALID_YAML}\nretrieval:\n  modelsResident: false\n` as never,
      )
      const switchedOff = await loadConfig()
      expect(switchedOff.ok && switchedOff.value.retrieval.modelsResident).toBe(false)
    })

    it('should parse incognito flag', async () => {
      vi.mocked(fsMock.readFile).mockResolvedValue(VALID_YAML as never)
      const result = await loadConfig()
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.value.incognito).toBe(true)
    })

    it('should keep literal API keys unchanged', async () => {
      vi.mocked(fsMock.readFile).mockResolvedValue(VALID_YAML as never)
      const result = await loadConfig()
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.value.tools[0]?.apiKey).toBe('sk-literal-key')
    })

    it('should resolve env: prefixed API keys from environment', async () => {
      process.env.MY_API_KEY = 'resolved-secret'
      const yaml = `
tools:
  - name: cursor
    provider: openai
    apiKey: env:MY_API_KEY
    baseUrl: https://api.openai.com/v1
`
      vi.mocked(fsMock.readFile).mockResolvedValue(yaml as never)
      const result = await loadConfig()
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.value.tools[0]?.apiKey).toBe('resolved-secret')
      delete process.env.MY_API_KEY
    })

    it('should keep env:VAR_NAME when the env variable is not set', async () => {
      delete process.env.MISSING_KEY
      const yaml = `
tools:
  - name: cursor
    provider: openai
    apiKey: env:MISSING_KEY
    baseUrl: https://api.openai.com/v1
`
      vi.mocked(fsMock.readFile).mockResolvedValue(yaml as never)
      const result = await loadConfig()
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.value.tools[0]?.apiKey).toBe('env:MISSING_KEY')
    })

    it('should expand ~ in walletDir', async () => {
      const yaml = 'walletDir: ~/my-wallet\n'
      vi.mocked(fsMock.readFile).mockResolvedValue(yaml as never)
      const result = await loadConfig()
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.value.walletDir).toBe(`${homedir()}/my-wallet`)
      expect(result.value.walletDir).not.toContain('~')
    })
  })

  describe('when config file does not exist (ENOENT)', () => {
    it('should return ok: true with defaults', async () => {
      const err = Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' })
      vi.mocked(fsMock.readFile).mockRejectedValue(err)
      const result = await loadConfig()
      expect(result.ok).toBe(true)
    })

    it('should use default proxy port 4100', async () => {
      const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      vi.mocked(fsMock.readFile).mockRejectedValue(err)
      const result = await loadConfig()
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.value.proxy.port).toBe(4100)
    })

    it('should use the provided walletDir as the default walletDir', async () => {
      const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      vi.mocked(fsMock.readFile).mockRejectedValue(err)
      const result = await loadConfig('/explicit/wallet')
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.value.walletDir).toBe('/explicit/wallet')
    })

    it('should use ~/.dhakira as walletDir when no argument is given', async () => {
      const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      vi.mocked(fsMock.readFile).mockRejectedValue(err)
      const result = await loadConfig()
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.value.walletDir).toBe(join(homedir(), '.dhakira'))
    })
  })

  describe('when config file is malformed', () => {
    it('should return ok: false on file read errors other than ENOENT', async () => {
      const err = Object.assign(new Error('Permission denied'), { code: 'EACCES' })
      vi.mocked(fsMock.readFile).mockRejectedValue(err)
      const result = await loadConfig()
      expect(result.ok).toBe(false)
    })
  })

  describe('partial config merging with defaults', () => {
    it('should fall back to default dashboard port when not specified', async () => {
      vi.mocked(fsMock.readFile).mockResolvedValue('proxy:\n  port: 5000\n' as never)
      const result = await loadConfig()
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.value.dashboard.port).toBe(4101)
    })

    it('should fall back to default injection settings when not specified', async () => {
      vi.mocked(fsMock.readFile).mockResolvedValue('incognito: true\n' as never)
      const result = await loadConfig()
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.value.injection.maxTokens).toBe(1800)
      expect(result.value.injection.minRelevanceScore).toBe(0.3)
      expect(result.value.injection.recencyBoost).toBe(0.3)
      expect(result.value.injection.maxTurns).toBe(8)
    })

    it('should default existing configs without capture settings to v2', async () => {
      vi.mocked(fsMock.readFile).mockResolvedValue('incognito: true\n' as never)
      const result = await loadConfig()
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.value.capture.pipelineVersion).toBe('v2')
      expect(result.value.capture.debug).toBe(false)
    })

    it('should fall back to defaults for unrecognised injection fields', async () => {
      vi.mocked(fsMock.readFile).mockResolvedValue('injection:\n  maxTokens: 500\n' as never)
      const result = await loadConfig()
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.value.injection.maxTokens).toBe(500)
      expect(result.value.injection.minRelevanceScore).toBe(0.3)
    })

    it('should ignore tool entries with invalid provider', async () => {
      const yaml = `
tools:
  - name: bad-tool
    provider: invalid
    apiKey: key
    baseUrl: https://example.com
  - name: cursor
    provider: openai
    apiKey: sk-good
    baseUrl: https://api.openai.com/v1
`
      vi.mocked(fsMock.readFile).mockResolvedValue(yaml as never)
      const result = await loadConfig()
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.value.tools).toHaveLength(1)
      expect(result.value.tools[0]?.name).toBe('cursor')
    })
  })
})

describe('local extraction consent at the config boundary', () => {
  it('does not retain a resolved extraction credential or follow a nested reference', async () => {
    const { extractionMode } = await import('../../src/config/extraction.js')
    vi.stubEnv('DHAKIRA_EXAMPLE', 'synthetic')
    vi.stubEnv('DHAKIRA_OTHER', 'synthetic-other')
    try {
      vi.mocked(fsMock.readFile).mockResolvedValue(
        'extraction: { apiKey: env:DHAKIRA_EXAMPLE }' as never,
      )
      const result = await loadConfig('/custom/wallet')
      if (!result.ok) throw result.error
      const cfg = result.value.extraction
      expect(extractionMode(cfg)).toBe('external')
      vi.stubEnv('DHAKIRA_EXAMPLE', undefined)
      expect(extractionMode(cfg)).toBe('off')
      vi.stubEnv('DHAKIRA_EXAMPLE', 'env:DHAKIRA_OTHER')
      expect(extractionMode(cfg)).toBe('off')
    } finally {
      vi.unstubAllEnvs()
    }
  })
  it('does not select a provider from conflicting or malformed settings', async () => {
    for (const local of ['true', '"true"', '1', 'null']) {
      vi.mocked(fsMock.readFile).mockResolvedValue(
        `extraction: { local: ${local}, apiKey: synthetic }` as never,
      )
      const result = await loadConfig('/custom/wallet')
      expect(result.ok && result.value.extraction).toMatchObject({ apiKey: '', local: false })
    }
  })
  it.each([
    ['{}', false],
    ['{ local: true }', true],
    ['{ local: "true" }', false],
    ['{ apiKey: "env:DHAKIRA_UNSET_EXTRACT_KEY" }', false],
    ['{ local: true, apiKey: "env:DHAKIRA_UNSET_EXTRACT_KEY" }', false],
  ] as const)('reads %s without guessing at permission', async (raw, local) => {
    vi.mocked(fsMock.readFile).mockResolvedValue(`extraction: ${raw}\n` as never)
    const result = await loadConfig('/custom/wallet')
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value.extraction.local).toBe(local)
  })
})
