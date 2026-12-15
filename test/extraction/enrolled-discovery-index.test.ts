import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { launch, modes } from '../helpers/enrolled-discovery-index-support.js'

// Every run and failure is retained; never delete a native root in test teardown.
const parent = process.env.ENROLLED_PROOF_ROOT ?? realpathSync(tmpdir())
mkdirSync(parent, { recursive: true })
const base = mkdtempSync(join(realpathSync(parent), 'enrolled-index-'))
describe.sequential('enrolled deferred discovery native boundaries', () => {
  for (const mode of modes)
    it(mode, async () => {
      const result = await launch(base, 'native', mode)
      expect(result.code).toBe(0)
    }, 60000)
  for (const mode of ['main-chain', 'main-legacy-control'])
    it('unchanged actual ' + mode, async () => {
      const result = await launch(base, 'original', mode, true)
      expect(result.code).toBe(0)
    }, 60000)
})
