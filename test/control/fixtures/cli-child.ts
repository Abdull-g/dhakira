// Verify synthetic HOME before importing the actual CLI router. Never fall back
// to the operator's real wallet if this platform ignores the isolated HOME.
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
const expectedHome = process.argv[2]
const action = process.argv[3]
if (
  !expectedHome ||
  (action !== 'status' && action !== 'stop') ||
  (await realpath(homedir())) !== (await realpath(expectedHome))
)
  throw new Error('synthetic HOME isolation failed')
const entry = new URL('../../../src/cli.ts', import.meta.url)
process.argv = [process.execPath, fileURLToPath(entry), action]
await import(entry.href)
