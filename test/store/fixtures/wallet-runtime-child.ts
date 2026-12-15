// Synthetic IPC fixture only: temporary wallets, no models, sockets or network.
import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  assertWalletRuntimeActivity,
  inspectWalletRuntime,
  openWalletRuntime,
  type ResourceCloseProof,
  recoverWalletRuntime,
} from '../../../src/store/wallet-runtime.js'

const [mode, wallet, token] = process.argv.slice(2)
function send(value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!process.send) return reject(new Error('IPC channel required'))
    process.send(value, (error: Error | null) => (error ? reject(error) : resolve()))
  })
}
function command(): Promise<void> {
  return new Promise((resolve) => process.once('message', () => resolve()))
}
function errorFields(error: unknown): { code?: string; message: string } {
  return {
    code: (error as { code?: string }).code,
    message: error instanceof Error ? error.message : String(error),
  }
}

try {
  if (mode === 'recover') {
    await recoverWalletRuntime(wallet, token)
    await send({ result: 'recovered' })
  } else {
    const runtime = await openWalletRuntime(wallet, { mode: 'daemon' })
    await runtime.run('synthetic-capture', async () => {
      await assertWalletRuntimeActivity(wallet)
      await appendFile(join(wallet, 'runtime-visits'), `${process.pid}\n`)
      if (mode.startsWith('close-')) {
        runtime.registerResource('synthetic-native', async (): Promise<ResourceCloseProof> => {
          if (mode === 'close-failed') throw new Error('synthetic disposal failed')
          // An untyped JS adapter returning void must not count as native-close proof.
          if (mode === 'close-void') return undefined as unknown as ResourceCloseProof
          return 'process-exit-required'
        })
      }
    })
    const release = mode === 'hold' || mode.startsWith('close-') ? command() : undefined
    await send({ result: 'acquired', inspection: await inspectWalletRuntime(wallet) })
    if (mode.startsWith('close-')) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const proof = await runtime.close({ timeoutMs: 1000 })
          await send({ result: 'unexpected-close', proof, status: runtime.status() })
        } catch (error) {
          await send({ result: 'close-error', ...errorFields(error), status: runtime.status() })
        }
      }
      // Only actual process death, never the failed close response, ends ownership.
      await release
    } else {
      await release
      const proof = await runtime.close()
      await send({ result: 'closed', proof, inspection: await inspectWalletRuntime(wallet) })
    }
  }
} catch (error) {
  await send({ result: 'error', ...errorFields(error) })
} finally {
  process.disconnect?.()
}
