import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { buildTurnFilePath, formatTurnPair } from '../../src/capture/turns.ts'
import { getDefaults } from '../../src/config/defaults.ts'
import { createWalletStore } from '../../src/retrieval/store.ts'
import { initializeVerifiedPolicy } from '../../src/store/policy.ts'
import { openWalletRuntime } from '../../src/store/wallet-runtime.ts'

export async function adapterWallet(
  walletDir: string,
  tool = 'codex',
  text = 'PostgreSQL CANARY_ADAPTER memory',
) {
  await mkdir(walletDir, { recursive: true })
  await writeFile(join(walletDir, 'config.yaml'), 'incognito: false\n')
  const runtime = await openWalletRuntime(walletDir)
  const made = await createWalletStore(walletDir, { runtime, modelsResident: false })
  if (!made.ok) {
    await runtime.close()
    throw made.error
  }
  const store = made.value
  const config = getDefaults()
  config.walletDir = walletDir
  config.incognito = false
  config.injection.minRelevanceScore = 0
  config.injection.maxTokens = 4000
  const projectId = 'explicit:adapter'
  try {
    await runtime.run('fixture:policy', () =>
      initializeVerifiedPolicy(walletDir, {
        mode: 'same-project',
        acknowledgeLegacyOmission: true,
      }),
    )
    const turn = {
      id: 'turn_adapter',
      sessionId: 'session_adapter',
      tool,
      projectId,
      timestamp: new Date().toISOString(),
      turnIndex: 0,
      contextFingerprint: 'synthetic',
      userContent: 'PostgreSQL coding preferences static language TypeScript',
      assistantContent: text,
    }
    const turnPath = buildTurnFilePath(walletDir, turn)
    await mkdir(dirname(turnPath), { recursive: true })
    await writeFile(turnPath, formatTurnPair(turn))
    await store.update({ collections: ['turns'] })
    return { runtime, store, config, projectId, turnPath, turn }
  } catch (error) {
    await runtime.close()
    throw error
  }
}
