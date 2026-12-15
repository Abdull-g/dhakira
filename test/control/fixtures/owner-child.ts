// Synthetic test process only: no product providers, models, live wallets or PID signals.
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { startDaemonControl } from '../../../src/control/server.ts'
import { openWalletRuntime } from '../../../src/store/wallet-runtime.ts'

const wallet = process.argv[2]
if (!wallet) throw new Error('synthetic wallet required')
const runtime = await openWalletRuntime(wallet, { mode: 'daemon' })
await runtime.run('synthetic-resource', async () =>
  runtime.registerResource('synthetic-resource', async () => {
    await runtime.assertOwned()
    await writeFile(join(wallet, 'closed-by-owner'), String(process.pid))
    return 'closed'
  }),
)
await startDaemonControl(runtime, {
  receiptGraceMs: 1000,
  shutdown: () => runtime.close(),
  onClosed: () => {
    process.send?.({ closed: true })
    process.disconnect?.()
  },
})
process.send?.({ ready: true })
