// Injection type definitions

import type { WalletConfig } from '../config/schema.js'
import type { NormalizedMessage } from '../proxy/types.js'

export interface InjectionBlock {
  /** The full text to prepend to system prompt */
  text: string
  /** Token count of the injection block */
  tokenCount: number
  /** Included Layer-1 turn entries only, excluding profile/project/owner-statement layers. */
  memoryCount: number
  /** Whether the global identity (## About You) was included */
  hasProfile: boolean
  /** Whether a scoped project doc (## Project) was included (T08) */
  hasProject: boolean
  /** Exact entries surviving budget and final egress, not all retrieved candidates. */
  includedTurnIds?: string[]
  /** Dedicated current-owner entries; derived views may cite overlapping claims separately. */
  includedClaimIds?: string[]
}

export interface InjectionContext {
  /** Current conversation messages (for building search query) */
  messages: NormalizedMessage[]
  /** Current system prompt (to calculate budget) */
  currentSystemPrompt: string | null
  /** Config for injection limits */
  config: WalletConfig['injection']
}
