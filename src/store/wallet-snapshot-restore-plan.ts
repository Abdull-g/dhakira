import { stringify } from 'yaml'
import { bundleHash, bundleObject } from './wallet-bundle.js'
import { projectImportOriginV1 } from './wallet-import-catalog.js'
import { readCanonicalSnapshotV2 } from './wallet-snapshot.js'
import {
  type Payload,
  type RestoreOptions,
  type RestoreResult,
  snapshotFailure,
} from './wallet-snapshot-types.js'
import { clean, iso, need, suppressionLedger } from './wallet-snapshot-validation.js'
/** File data only. Native startup import review/admission and atomic publication are NOT implemented. */
export function planFreshSnapshotRestoreV2(
  manifestBytes: Uint8Array,
  payloads: Payload[],
  options: RestoreOptions,
): RestoreResult {
  try {
    const verified = readCanonicalSnapshotV2(manifestBytes, payloads)
    const s = verified.snapshot
    const o = bundleObject(clean(options), [
      'targetDataWalletId',
      'targetPrivacyGeneration',
      'restoredAt',
      'currentSuppression',
      'acceptHistoricalSnapshot',
    ])
    need(typeof o.targetDataWalletId === 'string' && /^w_[a-f0-9]{32}$/.test(o.targetDataWalletId))
    need(
      typeof o.targetPrivacyGeneration === 'string' &&
        /^[a-f0-9]{32}$/.test(o.targetPrivacyGeneration),
    )
    need(
      !s.origins.some((x) => x.sourceWalletId === o.targetDataWalletId) &&
        o.targetPrivacyGeneration !== s.privacy.sourceGeneration,
      'stale_ref',
    )
    iso(o.restoredAt)
    need(Date.parse(o.restoredAt as string) >= Date.parse(s.snapshot.at), 'stale_ref')
    need(typeof o.acceptHistoricalSnapshot === 'boolean')
    const carried = s.suppression.state === 'carried' ? s.suppression.ledger : null
    const current = o.currentSuppression === null ? null : suppressionLedger(o.currentSuppression)
    for (const ledger of [carried, current])
      if (ledger) {
        need(
          s.origins.some((x) => x.key === ledger.originKey),
          'suppression_origin_unknown',
        )
        need(ledger.entries.length === 0, 'suppression_closure_unsupported')
      }
    if (current && carried)
      need(current.originKey === carried.originKey, 'suppression_origin_unknown')
    const files: Payload[] = []
    const paths = new Set<string>()
    const put = (path: string, bytes: Uint8Array): void => {
      const folded = path.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC')
      need(!paths.has(folded), 'duplicate_identity')
      paths.add(folded)
      files.push({ path, bytes: new Uint8Array(bytes) })
    }
    const json = (path: string, value: unknown): void =>
      put(path, Buffer.from(JSON.stringify(value)))
    const root = '.portability/imports/' + s.snapshot.id + '/'
    for (const r of s.records)
      if (r.slot === 'current') {
        need(r.originalPath)
        put(r.originalPath, verified.payloads.get(r.body.sha256) as Uint8Array)
      }
    for (const c of s.controls)
      put(c.originalPath, verified.payloads.get(c.body.sha256) as Uint8Array)
    put(root + 'snapshot.json', verified.manifest)
    for (const [hash, b] of verified.payloads) put(root + 'blobs/' + hash + '.bin', b)
    json('.portability/identity.json', {
      schemaVersion: 1,
      dataWalletId: o.targetDataWalletId,
      createdAt: o.restoredAt,
    })
    json(
      root + 'origin.json',
      projectImportOriginV1(s, bundleHash(verified.manifest), o.targetDataWalletId),
    )
    put(
      'config.yaml',
      Buffer.from(
        stringify({
          incognito: true,
          ownerPrivacy: {
            schemaVersion: 1,
            generation: o.targetPrivacyGeneration,
            captureExclusions: s.privacy.captureExclusions,
            receipts: [],
          },
        }),
      ),
    )
    files.sort((a, b) => (a.path < b.path ? -1 : 1))
    return {
      status: 'planned-paused',
      files,
      activation: 'blocked',
      deletionFreshness: 'unknown',
      authority: 'none',
    }
  } catch (error) {
    return snapshotFailure(error)
  }
}
