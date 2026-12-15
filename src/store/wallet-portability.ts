// Pure data boundary: no filesystem, runtime, clock, random, config-loader or model imports.
import { isAlias, isMap, parseDocument, visit } from 'yaml'
import type { OwnerPrivacyV1 } from './owner-privacy-types.js'
import { data, validateOwnerPrivacy } from './owner-privacy-validation.js'
import { bundleBytes, bundleMode, bundleText } from './wallet-bundle.js'
import type { BundleManifest } from './wallet-bundle-types.js'
import type {
  NormalizedExportRequest,
  NormalizedVerifyRequest,
  OfflinePortabilityReceipt,
  PortabilityCode,
  PortabilityProjectionCode,
} from './wallet-portability-types.js'
export const PORTABILITY_LIMITS = Object.freeze({
  facts: 127,
  fileBytes: 65536,
  payloadBytes: 2 * 1024 * 1024,
  manifestBytes: 128 * 1024,
  configBytes: 256 * 1024,
  entries: 256,
  observations: 1024,
  steps: 20000,
  readBytes: 8 * 1024 * 1024,
  writeBytes: 2 * 1024 * 1024 + 128 * 1024,
})
export class PortabilityRefusal extends Error {
  constructor(
    readonly code: PortabilityCode,
    readonly projectionCode?: PortabilityProjectionCode,
  ) {
    super(code)
    this.name = 'PortabilityRefusal'
  }
}
function deny(code: PortabilityCode = 'invalid-input'): never {
  throw new PortabilityRefusal(code)
}
function record(
  v: unknown,
  fields: readonly string[],
  required: readonly string[] = [],
): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) deny()
  const p = Object.getPrototypeOf(v)
  if (p !== Object.prototype && p !== null) deny()
  const out: Record<string, unknown> = Object.create(null)
  for (const k of Reflect.ownKeys(v)) {
    if (typeof k !== 'string' || !fields.includes(k)) deny()
    const d = Object.getOwnPropertyDescriptor(v, k)!
    if (!d.enumerable || !('value' in d)) deny()
    out[k] = d.value
  }
  if (required.some((k) => !Object.hasOwn(out, k))) deny()
  return out
}
function path(v: unknown): string {
  if (
    typeof v !== 'string' ||
    !v.startsWith('/') ||
    v === '/' ||
    Buffer.byteLength(v) > 4096 ||
    v.includes('\0') ||
    v.includes('\\') ||
    v
      .split('/')
      .slice(1)
      .some((x) => !x || x === '.' || x === '..' || reserved(x))
  )
    deny()
  return v
}
function reserved(v: string): boolean {
  const n = v.normalize('NFKC').toLowerCase()
  return n.startsWith('.wallet-') || n === 'wallet.sqlite' || n.startsWith('wallet.sqlite-')
}
function wait(v: unknown): number {
  if (v === undefined) return 30000
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > 300000) deny()
  return v
}
export function normalizeExportRequest(
  walletDir: unknown,
  options: unknown,
): NormalizedExportRequest {
  const o = record(options, ['destination', 'mode', 'waitMs'], ['destination', 'mode'])
  const d = record(o.destination, ['parentDir', 'name'], ['parentDir', 'name'])
  if (
    typeof d.name !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(d.name) ||
    reserved(d.name)
  )
    deny()
  // Check descriptors before accepted mode normalization can inspect any value.
  const m = record(o.mode, ['kind', 'rawArchive', 'acknowledgment'], ['kind', 'rawArchive'])
  let mode: ReturnType<typeof bundleMode>
  try {
    mode = bundleMode(m)
  } catch {
    return deny()
  }
  return Object.freeze({
    walletDir: path(walletDir),
    destination: Object.freeze({ parentDir: path(d.parentDir), name: d.name }),
    mode: Object.freeze(mode),
    waitMs: wait(o.waitMs),
  })
}
export function normalizeVerifyRequest(
  bundleDir: unknown,
  options: unknown = {},
): NormalizedVerifyRequest {
  const o = record(options, ['waitMs'])
  return Object.freeze({ bundleDir: path(bundleDir), waitMs: wait(o.waitMs) })
}
const caches = ['wallet.sqlite', 'wallet.sqlite-wal', 'wallet.sqlite-shm', 'wallet.sqlite-journal']
export function selectSourceLayout(names: readonly string[]): {
  config: boolean
  caches: string[]
} {
  if (names.length > PORTABILITY_LIMITS.entries) deny('limit-exceeded')
  const allowed = [
    'memories',
    'config.yaml',
    '.wallet-runtime.lock',
    '.wallet-runtime-lease',
    ...caches,
  ]
  if (
    !names.includes('memories') ||
    new Set(names).size !== names.length ||
    names.some((n) => !allowed.includes(n))
  )
    deny('unsupported-source-layout')
  return {
    config: names.includes('config.yaml'),
    caches: names.filter((n) => caches.includes(n)).sort(),
  }
}
export function selectSourceFacts(names: readonly string[]): string[] {
  if (
    !names.length ||
    names.length > 127 ||
    new Set(names.map((n) => n.toLowerCase())).size !== names.length ||
    names.some((n) => !/^([A-Za-z0-9][A-Za-z0-9_-]{0,127})\.md$/.test(n))
  )
    deny('unsupported-source-layout')
  return names.map((n) => n.slice(0, -3)).sort()
}
export interface SourcePrivacy {
  incognito: boolean
  ownerPrivacy?: OwnerPrivacyV1
}
const ordinary: Record<string, Record<string, string>> = {
  proxy: { port: 'number', host: 'string' },
  dashboard: { port: 'number', host: 'string' },
  capture: { pipelineVersion: 'pipeline', debug: 'boolean' },
  extraction: { model: 'string', apiKey: 'string', baseUrl: 'string', consolidate: 'boolean' },
  retrieval: { modelsResident: 'boolean' },
  injection: {
    maxTokens: 'number',
    minRelevanceScore: 'number',
    recencyBoost: 'number',
    maxTurns: 'number',
    globalMaxTokens: 'number',
    projectMaxTokens: 'number',
  },
}
function ordinaryFields(v: unknown, schema: Record<string, string>): void {
  const o = record(v, Object.keys(schema))
  for (const [k, x] of Object.entries(o)) {
    const t = schema[k]
    if (
      t === 'pipeline'
        ? typeof x !== 'string' || !['v1', 'v2'].includes(x)
        : t === 'provider'
          ? typeof x !== 'string' || !['openai', 'anthropic'].includes(x)
          : typeof x !== t || (t === 'number' && !Number.isFinite(x))
    )
      deny('unsupported-config-extension')
  }
}
/** null means an actual tracked ENOENT observation, never a read/parse fallback. */
export function parseSourcePrivacy(bytes: Uint8Array | null): SourcePrivacy {
  if (bytes === null) return { incognito: false }
  try {
    const text = bundleText(bundleBytes(bytes, PORTABILITY_LIMITS.configBytes))
    const doc = parseDocument(text, { strict: true, uniqueKeys: true })
    if (doc.errors.length || doc.warnings.length || (doc.contents !== null && !isMap(doc.contents)))
      deny('unsupported-config-extension')
    let nodes = 0
    visit(doc, (_k, node, path) => {
      if (++nodes > 8192 || path.length > 18 || isAlias(node)) deny('unsupported-config-extension')
    })
    const clean = data(doc.toJS({ maxAliasCount: 0 }) ?? {}, PORTABILITY_LIMITS.configBytes)
    const c = record(clean, [
      'walletDir',
      ...Object.keys(ordinary),
      'tools',
      'incognito',
      'ownerPrivacy',
    ])
    if (Object.hasOwn(c, 'walletDir') && typeof c.walletDir !== 'string')
      deny('unsupported-config-extension')
    if (Object.hasOwn(c, 'incognito') && typeof c.incognito !== 'boolean')
      deny('unsupported-config-extension')
    for (const k of Object.keys(ordinary))
      if (Object.hasOwn(c, k)) ordinaryFields(c[k], ordinary[k])
    if (Object.hasOwn(c, 'tools')) {
      if (!Array.isArray(c.tools)) deny('unsupported-config-extension')
      for (const t of c.tools)
        ordinaryFields(t, {
          name: 'string',
          provider: 'provider',
          apiKey: 'string',
          baseUrl: 'string',
        })
    }
    const result: SourcePrivacy = { incognito: c.incognito === true }
    if (Object.hasOwn(c, 'ownerPrivacy')) result.ownerPrivacy = validateOwnerPrivacy(c.ownerPrivacy)
    return result
  } catch {
    return deny('unsupported-config-extension')
  }
}
/** Exact first-slice shape after the accepted canonical parser; not payload semantics. */
export function fixedBundleLayout(m: BundleManifest): string[] {
  const facts = m.entries.filter((e) => e.role === 'fact'),
    privacy = m.entries.filter((e) => e.role === 'privacy')
  if (
    !facts.length ||
    facts.length > 127 ||
    privacy.length !== 1 ||
    m.entries.length !== facts.length + 1 ||
    privacy[0].id !== 'owner-privacy' ||
    privacy[0].path !== 'data/privacy/owner.json' ||
    privacy[0].requiredRefs.length !== 0 ||
    m.privacyRevision !== privacy[0].revision ||
    facts.some(
      (e) =>
        !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(e.id) ||
        e.path !== 'data/facts/' + e.id + '.md' ||
        e.requiredRefs.length !== 1 ||
        e.requiredRefs[0].role !== 'privacy' ||
        e.requiredRefs[0].id !== 'owner-privacy' ||
        e.requiredRefs[0].revision !== m.privacyRevision,
    ) ||
    new Set(facts.map((e) => e.id.toLowerCase())).size !== facts.length
  )
    deny('invalid-bundle')
  return m.entries.map((e) => e.path).sort()
}
const codes: readonly PortabilityCode[] = [
  'invalid-input',
  'context-denied',
  'capacity',
  'owner-unavailable',
  'root-retained',
  'unsupported-runtime-lease',
  'unsupported-source-layout',
  'unsupported-config-extension',
  'unsupported-projection',
  'invalid-source',
  'source-changed',
  'destination-exists',
  'destination-unsafe',
  'destination-changed',
  'invalid-bundle',
  'limit-exceeded',
  'io-unconfirmed',
  'lifetime-unconfirmed',
  'release-unconfirmed',
  'wait-expired',
  'observation-expired-before-action',
]
const stages = [
  'validation',
  'acquiring',
  'sealing',
  'source-snapshot',
  'projection',
  'destination-create',
  'write',
  'verify',
  'publication',
  'finalizing',
  'releasing',
  'closed',
  'blocked-held',
  'release-unconfirmed',
]
const projectionCodes: readonly PortabilityProjectionCode[] = [
  'role_unsupported',
  'raw_archive_unsupported',
  'control_closure_unsupported',
  'fact_closure_unsupported',
  'known_secret_present',
  'content_scan_limit',
  'privacy_format_unsupported',
  'empty_fact_set',
]
const claims = {
  authority: 'none',
  maintenanceReady: false,
  completeWallet: false,
  semanticComplete: false,
  restoreEligible: false,
  scope: 'provided-subset-only',
  deletionFreshness: 'unknown',
} as const
/** Engine metadata in, immutable allowlisted observation out. Never an I/O permission. */
export function portabilityReceipt(value: unknown): OfflinePortabilityReceipt {
  const v = record(
    data(value),
    [
      'operation',
      'operationId',
      'outcome',
      'code',
      'stage',
      'publication',
      'durability',
      'release',
      'resources',
      'remainder',
      'summary',
      'projectionCode',
      'sourceOwnership',
    ],
    ['operation', 'operationId', 'outcome', 'code', 'stage', 'resources'],
  )
  if (
    v.operationId !== null &&
    (typeof v.operationId !== 'string' || !/^op_[a-f0-9]{32}$/.test(v.operationId))
  )
    deny()
  if (v.summary !== undefined) {
    const s = record(
      v.summary,
      ['files', 'payloadBytes', 'manifestSha256'],
      ['files', 'payloadBytes', 'manifestSha256'],
    )
    if (
      !Number.isSafeInteger(s.files) ||
      Number(s.files) < 2 ||
      Number(s.files) > 128 ||
      !Number.isSafeInteger(s.payloadBytes) ||
      Number(s.payloadBytes) < 1 ||
      Number(s.payloadBytes) > PORTABILITY_LIMITS.payloadBytes ||
      typeof s.manifestSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(s.manifestSha256)
    )
      deny()
    v.summary = Object.freeze({ ...s })
  }
  if (v.outcome === 'exported-limited') {
    if (
      v.operation !== 'export-standalone-facts' ||
      !v.operationId ||
      v.code !== 'standalone-facts-only' ||
      v.stage !== 'closed' ||
      v.publication !== 'verified-visible' ||
      v.durability !== 'directory-sync-confirmed' ||
      v.release !== 'complete' ||
      v.resources !== 'closed' ||
      v.remainder !== 'none' ||
      !v.summary
    )
      deny()
  } else if (v.outcome === 'verified-provided-set') {
    if (
      v.operation !== 'verify-standalone-fact-bundle' ||
      !v.operationId ||
      v.code !== 'provided-set-intact' ||
      v.stage !== 'closed' ||
      v.resources !== 'closed' ||
      v.sourceOwnership !== 'not-applicable' ||
      !v.summary
    )
      deny()
  } else {
    if (
      (v.outcome !== 'blocked' && v.outcome !== 'pending') ||
      !codes.includes(v.code as PortabilityCode) ||
      !stages.includes(v.stage as string) ||
      !['closed', 'pending', 'unconfirmed'].includes(v.resources as string)
    )
      deny()
    if (v.outcome === 'pending' && (!v.operationId || v.code !== 'wait-expired')) deny()
    if (
      v.projectionCode !== undefined &&
      (v.code !== 'unsupported-projection' ||
        !projectionCodes.includes(v.projectionCode as PortabilityProjectionCode))
    )
      deny()
  }
  if (v.operation === 'export-standalone-facts') {
    if (
      v.sourceOwnership !== undefined ||
      !['none', 'staging-only', 'rename-unconfirmed', 'verified-visible'].includes(
        v.publication as string,
      ) ||
      !['not-applicable', 'unconfirmed', 'directory-sync-confirmed'].includes(
        v.durability as string,
      ) ||
      !['complete', 'not-attempted', 'unconfirmed'].includes(v.release as string) ||
      !['none', 'private-envelope-retained', 'unknown'].includes(v.remainder as string) ||
      (v.durability === 'directory-sync-confirmed' && v.publication !== 'verified-visible')
    )
      deny()
  } else if (v.operation === 'verify-standalone-fact-bundle') {
    if (
      v.sourceOwnership !== 'not-applicable' ||
      ['publication', 'durability', 'release', 'remainder', 'projectionCode'].some((k) =>
        Object.hasOwn(v, k),
      )
    )
      deny()
  } else deny()
  if (v.outcome === 'exported-limited' || v.outcome === 'verified-provided-set') {
    if (Object.hasOwn(v, 'projectionCode')) deny()
  }
  return Object.freeze({ ...claims, ...v }) as unknown as OfflinePortabilityReceipt
}
