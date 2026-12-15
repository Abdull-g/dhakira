/** Observations only: no receipt or operation ID grants authority or permits retry. */
import type { BundleMode, BundleProjectionResult } from './wallet-bundle-types.js'
export interface StandaloneFactExportOptions {
  destination: { parentDir: string; name: string }
  mode: BundleMode
  waitMs?: number
}
export interface StandaloneFactVerifyOptions {
  waitMs?: number
}
export interface PortabilityClaims {
  authority: 'none'
  maintenanceReady: false
  completeWallet: false
  semanticComplete: false
  restoreEligible: false
  scope: 'provided-subset-only'
  deletionFreshness: 'unknown'
}
export interface PortabilitySummary {
  files: number
  payloadBytes: number
  manifestSha256: string
}
export type PortabilityStage =
  | 'validation'
  | 'acquiring'
  | 'sealing'
  | 'source-snapshot'
  | 'projection'
  | 'destination-create'
  | 'write'
  | 'verify'
  | 'publication'
  | 'finalizing'
  | 'releasing'
  | 'closed'
  | 'blocked-held'
  | 'release-unconfirmed'
export type PortabilityCode =
  | 'invalid-input'
  | 'context-denied'
  | 'capacity'
  | 'owner-unavailable'
  | 'root-retained'
  | 'unsupported-runtime-lease'
  | 'unsupported-source-layout'
  | 'unsupported-config-extension'
  | 'unsupported-projection'
  | 'invalid-source'
  | 'source-changed'
  | 'destination-exists'
  | 'destination-unsafe'
  | 'destination-changed'
  | 'invalid-bundle'
  | 'limit-exceeded'
  | 'io-unconfirmed'
  | 'lifetime-unconfirmed'
  | 'release-unconfirmed'
  | 'wait-expired'
  | 'observation-expired-before-action'
export type PortabilityPublication =
  | 'none'
  | 'staging-only'
  | 'rename-unconfirmed'
  | 'verified-visible'
export type PortabilityProjectionCode = Extract<
  BundleProjectionResult,
  { status: 'unsupported' }
>['code']
export type StandaloneFactExportReceipt = PortabilityClaims &
  (
    | {
        operation: 'export-standalone-facts'
        operationId: string
        outcome: 'exported-limited'
        code: 'standalone-facts-only'
        stage: 'closed'
        publication: 'verified-visible'
        durability: 'directory-sync-confirmed'
        release: 'complete'
        resources: 'closed'
        remainder: 'none'
        summary: PortabilitySummary
      }
    | {
        operation: 'export-standalone-facts'
        operationId: string | null
        outcome: 'blocked' | 'pending'
        code: PortabilityCode
        stage: PortabilityStage
        publication: PortabilityPublication
        durability: 'not-applicable' | 'unconfirmed' | 'directory-sync-confirmed'
        release: 'complete' | 'not-attempted' | 'unconfirmed'
        resources: 'closed' | 'pending' | 'unconfirmed'
        remainder: 'none' | 'private-envelope-retained' | 'unknown'
        summary?: PortabilitySummary
        projectionCode?: PortabilityProjectionCode
      }
  )
export type StandaloneFactVerifyReceipt = PortabilityClaims &
  (
    | {
        operation: 'verify-standalone-fact-bundle'
        operationId: string
        outcome: 'verified-provided-set'
        code: 'provided-set-intact'
        stage: 'closed'
        resources: 'closed'
        sourceOwnership: 'not-applicable'
        summary: PortabilitySummary
      }
    | {
        operation: 'verify-standalone-fact-bundle'
        operationId: string | null
        outcome: 'blocked' | 'pending'
        code: PortabilityCode
        stage: PortabilityStage
        resources: 'closed' | 'pending' | 'unconfirmed'
        sourceOwnership: 'not-applicable'
      }
  )
export type OfflinePortabilityReceipt = StandaloneFactExportReceipt | StandaloneFactVerifyReceipt
export interface NormalizedExportRequest {
  readonly walletDir: string
  readonly destination: Readonly<{ parentDir: string; name: string }>
  readonly mode: BundleMode
  readonly waitMs: number
}
export interface NormalizedVerifyRequest {
  readonly bundleDir: string
  readonly waitMs: number
}
