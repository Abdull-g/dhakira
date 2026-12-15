import { describe, expect, it } from 'vitest'
import { cases, launch } from '../helpers/owner-privacy-activation-proof-launch.js'

// No external PROOF_ROOT, app import, native owner, or test skip at collection.
describe.sequential('owner privacy finite native contracts', () => {
  for (const [mode] of cases)
    it(mode, async () => {
      const result = await launch(mode)
      expect(result.code).toBe(0)
    }, 90000)
})
