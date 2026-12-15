// Synthetic test process only. No models, networking or real wallet paths.
import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  inspectWalletWriteLock,
  recoverWalletWriteLock,
  withWalletWriteLock,
} from '../../../src/store/wallet-lock.js'

const [mode, wallet, token] = process.argv.slice(2)
function send(value: unknown): Promise<void> {
  return new Promise((resolve, reject) =>
    process.send?.(value, (error: Error | null) => (error ? reject(error) : resolve())),
  )
}
try {
  if (mode === 'recover') {
    await recoverWalletWriteLock(wallet, token)
    await send({ result: 'recovered' })
  } else {
    await withWalletWriteLock(wallet, async () => {
      await withWalletWriteLock(wallet, async () => {
        await appendFile(join(wallet, 'owned-visits'), process.pid + '\n')
      })
      await send({ result: 'acquired', inspection: await inspectWalletWriteLock(wallet) })
      if (mode === 'hold')
        await new Promise<void>((resolve) => process.once('message', () => resolve()))
    })
    await send({ result: 'released' })
  }
} catch (error) {
  await send({
    result: 'error',
    code: (error as { code?: string }).code,
    message: (error as Error).message,
  })
} finally {
  process.disconnect?.()
}
