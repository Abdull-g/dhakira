import type { WalletConfig } from './schema.js'

export function resolveApiKey(apiKey: string): string {
  if (/\s/u.test(apiKey)) return ''
  if (!/^env:/i.test(apiKey)) return apiKey
  if (!/^env:[A-Za-z_][A-Za-z0-9_]*$/.test(apiKey)) return ''
  const key = process.env[apiKey.slice(4)] ?? ''
  return /\s/u.test(key) || /^env:/i.test(key) ? '' : key
}

/** Credentials and permission to download weights are independent choices. */
export function extractionMode(config: WalletConfig['extraction']): 'off' | 'local' | 'external' {
  if (config.local === true) return config.apiKey === '' ? 'local' : 'off'
  return typeof config.apiKey === 'string' && resolveApiKey(config.apiKey).trim()
    ? 'external'
    : 'off'
}
