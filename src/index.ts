// Dhakira — Entry Point
// Composition root: wires all components together and starts the server.

import { createHash, randomBytes } from 'node:crypto'
import { access, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { QMDStore } from '@tobilu/qmd'
import { classifyConversation } from './capture/classifier.js'
import type { CapturePlan } from './capture/commit.js'
import {
  checkCaptureImportReservation,
  withCaptureImportRead,
  withCaptureImportReservation,
} from './capture/import-reservation.js'
import {
  type ContentBlock,
  ingestAnthropicTrace,
  ingestOpenAITrace,
  type TraceMessage,
} from './capture/ingest.js'
import { admitCapturePrivacy, assertCapturePrivacy, captureScope } from './capture/privacy.js'
import { planConversationCapture, publishCaptureEvent } from './capture/publication.js'
import { applyQualityGate } from './capture/quality-gate.js'
import { sanitizeTrace } from './capture/sanitizer.js'
import { extractTurnPairs } from './capture/turns.js'
import type { CapturedConversation } from './capture/types.js'
import { loadConfig } from './config/loader.js'
import type { WalletConfig } from './config/schema.js'
import { type DaemonControl, startDaemonControl } from './control/server.js'
import { createDashboardServer } from './dashboard/server.js'
import {
  type CommittedCaptureDiscovery,
  createCommittedCaptureDiscovery,
  maybeTriggerExtraction,
} from './extraction/trigger.js'
import type { CaptureIntegration } from './ingest.js'
import { createProxyRecall, gatherProxyRecallScope } from './proxy/recall-adapter.js'
import type { ProxyDeps } from './proxy/server.js'
import { createProxyServer } from './proxy/server.js'
import type { NormalizedMessage, NormalizedRequest } from './proxy/types.js'
import { indexTurnPair, startReconciliation, stopReconciliation } from './retrieval/indexer.js'
import { createWalletStore, getStoreRuntime } from './retrieval/store.js'
import { computeContextFingerprint } from './store/fingerprint.js'
import { type ForgetResult, runForget } from './store/forget.js'
import { bindOwnerPrivacyMirror } from './store/owner-privacy-mirror.js'
import {
  forgetReceipt,
  LEXICAL_REPAIR_GUIDANCE,
  SWEEP_INSPECTION_GUIDANCE,
  safeFailureCode,
} from './store/sweep-receipt.js'
import { withWalletWriteLock } from './store/wallet-lock.js'
import {
  assertWalletRuntimeActivity,
  currentWalletRuntime,
  openWalletRuntime,
  type WalletRuntime,
  WalletRuntimeError,
  withWalletActivity,
} from './store/wallet-runtime.js'
import { createLogger } from './utils/logger.js'
import { estimateMessagesTokens } from './utils/tokens.js'

const log = createLogger('main')

// ---------------------------------------------------------------------------
// Event output helpers
// ---------------------------------------------------------------------------

/** Format current time as [4:32 PM] */
function fmtTime(d = new Date()): string {
  let h = d.getHours()
  const m = d.getMinutes()
  const ampm = h >= 12 ? 'PM' : 'AM'
  h = h % 12 || 12
  return `[${h}:${String(m).padStart(2, '0')} ${ampm}]`
}

/** Write a clean event line to stdout (visible in foreground; discarded in daemon). */
function emit(line: string): void {
  process.stdout.write(`${line}\n`)
}

/** Startup reporting is non-fatal and retains confirmed writes on failed sweeps. */
export function reportStartupForget(result?: ForgetResult, error?: unknown): void {
  const receipt = forgetReceipt(
    result,
    error !== undefined || !result ? safeFailureCode(error, 'FORGET_SWEEP_INCOMPLETE') : undefined,
  )
  if ((receipt.forgotten ?? 0) > 0)
    emit('  Retired ' + receipt.forgotten + ' eligible memories (confirmed).')
  if (receipt.incomplete)
    log.warn('Startup forget sweep incomplete (non-fatal)', {
      ...receipt,
      guidance: SWEEP_INSPECTION_GUIDANCE,
      ...(receipt.indexRefreshPending ? { repair: LEXICAL_REPAIR_GUIDANCE } : {}),
    })
}

/** Verbose output accepts counts only; source text belongs in explicit owner inspection. */
export function formatRecallDiagnostics(stats: {
  retrievedTurns: number
  includedTurns: number
  elapsedMs: number
}): string {
  return `  Recall: ${stats.retrievedTurns} retrieved, ${stats.includedTurns} included (${(stats.elapsedMs / 1000).toFixed(2)}s). Inspect sources in the dashboard.`
}

// ---------------------------------------------------------------------------
// Personality line helpers
// ---------------------------------------------------------------------------

/**
 * Returns the mtime of the most recently written file in turns/, or null if
 * no turns have been captured yet.
 */
async function getLastTurnDate(walletDir: string): Promise<Date | null> {
  try {
    const turnsDir = join(walletDir, 'turns')
    const dateDirs = (await readdir(turnsDir)).sort()
    if (dateDirs.length === 0) return null
    const latestDateDir = dateDirs[dateDirs.length - 1]
    if (!latestDateDir) return null
    const files = await readdir(join(turnsDir, latestDateDir))
    const mdFiles = files.filter((f) => f.endsWith('.md'))
    if (mdFiles.length === 0) return null
    let latest: Date | null = null
    for (const f of mdFiles) {
      const s = await stat(join(turnsDir, latestDateDir, f))
      if (!latest || s.mtime > latest) latest = s.mtime
    }
    return latest
  } catch {
    return null
  }
}

/**
 * Check whether the first-injection marker exists.
 * Returns true if Dhakira has never injected context before.
 */
async function isFirstInjectionEver(walletDir: string): Promise<boolean> {
  try {
    await access(join(walletDir, '.first-injection-done'))
    return false
  } catch {
    return true
  }
}

/** Mark that the first injection has happened. */
async function markFirstInjectionDone(walletDir: string): Promise<void> {
  await writeFile(join(walletDir, '.first-injection-done'), '', 'utf8').catch(() => {})
}

// ---------------------------------------------------------------------------
// Response parsing
// ---------------------------------------------------------------------------

/**
 * Parse the assistant's text content from a provider response body.
 * Handles both non-streaming (single JSON) and streaming (SSE) formats
 * for OpenAI and Anthropic providers.
 * Returns null if the response can't be parsed or has no text content.
 */
function parseAssistantResponse(responseBody: Buffer, provider: string): string | null {
  const text = responseBody.toString('utf8')

  // --- Try non-streaming first (single JSON object) ---
  try {
    const json = JSON.parse(text) as Record<string, unknown>

    if (provider === 'anthropic') {
      // Anthropic format: { content: [{ type: "text", text: "..." }] }
      const content = json.content
      if (!Array.isArray(content)) return null
      const textParts = content
        .filter((c: Record<string, unknown>) => c.type === 'text' && typeof c.text === 'string')
        .map((c: Record<string, unknown>) => c.text as string)
      return textParts.length > 0 ? textParts.join('\n') : null
    }

    // OpenAI format: { choices: [{ message: { content: "..." } }] }
    const choices = json.choices
    if (!Array.isArray(choices) || choices.length === 0) return null
    const msg = (choices[0] as Record<string, unknown>).message as
      | Record<string, unknown>
      | undefined
    if (!msg || typeof msg.content !== 'string') return null
    return msg.content
  } catch {
    // JSON.parse failed — likely SSE streaming data. Fall through to SSE parser.
  }

  // --- SSE streaming fallback ---
  // Streaming responses are multiple "data: {...}" lines.
  // We extract text deltas from each line and concatenate them.
  try {
    const lines = text.split('\n')
    const parts: string[] = []

    for (const line of lines) {
      if (!line.startsWith('data: ')) continue
      const payload = line.slice(6).trim()
      if (payload === '[DONE]') break

      let chunk: Record<string, unknown>
      try {
        chunk = JSON.parse(payload) as Record<string, unknown>
      } catch {
        continue // Skip unparseable lines
      }

      if (provider === 'anthropic') {
        // Anthropic SSE: event types include content_block_delta with text_delta
        const delta = chunk.delta as Record<string, unknown> | undefined
        if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
          parts.push(delta.text)
        }
      } else {
        // OpenAI SSE: choices[].delta.content
        const choices = chunk.choices as Array<Record<string, unknown>> | undefined
        if (choices?.[0]) {
          const delta = choices[0].delta as Record<string, unknown> | undefined
          if (delta && typeof delta.content === 'string') {
            parts.push(delta.content)
          }
        }
      }
    }

    const result = parts.join('')
    return result.length > 0 ? result : null
  } catch {
    return null
  }
}

function traceContentToText(content: ContentBlock[]): string {
  return content
    .flatMap((block): string[] => {
      if (block.type === 'text') return [block.text]
      if (block.type === 'thinking') return [block.thinking]
      if (block.type === 'tool_use') return [`[tool_use: ${block.name}]`]
      if (block.type === 'tool_result') return [block.content]
      if (block.type === 'image') return ['[image]']
      return []
    })
    .join('\n')
}

function traceMessagesToNormalized(messages: TraceMessage[]): NormalizedMessage[] {
  return messages.flatMap((message): NormalizedMessage[] => {
    if (message.role === 'tool') return []
    return [{ role: message.role, content: traceContentToText(message.content) }]
  })
}

async function gatherProjectId(normalized: NormalizedRequest): Promise<string> {
  return (await gatherProxyRecallScope(normalized)).projectId
}

const proxyEvents = new WeakMap<NormalizedRequest, string>()
function proxyCaptureIdentity(
  normalized: NormalizedRequest,
  responseBody: Buffer,
): { eventId: string; requestDigest: string } {
  let eventId = proxyEvents.get(normalized)
  if (!eventId) {
    eventId = `event_${randomBytes(16).toString('hex')}`
    proxyEvents.set(normalized, eventId)
  }
  // Recompute on every retry: a changed payload with the same in-process event
  // identity is a conflict, not permission to acknowledge older frozen bytes.
  const requestDigest = createHash('sha256')
    .update(
      JSON.stringify([
        normalized.tool,
        normalized.provider,
        normalized.model,
        normalized.rawHeaders['x-dhakira-project'] ?? null,
        normalized.systemPrompt,
        normalized.messages,
        normalized.rawBody,
        responseBody.toString('utf8'),
      ]),
    )
    .digest('hex')
  return { eventId, requestDigest }
}

// Each proxy response owns a runtime task before it can wait. A second publisher
// must not change the wallet root while the first verifies its frozen outputs.
// Bound retained responses; never hold a file lock or a privacy permit in line.
const proxyPublications = new WeakMap<WalletRuntime, { tail: Promise<void>; size: number }>()
const MAX_PROXY_PUBLICATIONS = 32

async function publishProxyResponse(
  normalized: NormalizedRequest,
  responseBody: Buffer,
  config: WalletConfig,
  store: QMDStore,
  capture: CaptureIntegration,
) {
  const runtime = currentWalletRuntime()
  if (!runtime || config.incognito) return
  const lane = proxyPublications.get(runtime) ?? { tail: Promise.resolve(), size: 0 }
  if (lane.size >= MAX_PROXY_PUBLICATIONS) return
  const previous = lane.tail
  let release!: () => void
  lane.tail = new Promise<void>((done) => {
    release = done
  })
  lane.size++
  proxyPublications.set(runtime, lane)
  try {
    const event = proxyCaptureIdentity(normalized, responseBody)
    const result = await withCaptureImportReservation(
      config.walletDir,
      event,
      async () => {
        // Observe import and privacy state BEFORE waiting. A queued request cannot
        // borrow a later unpause, a replacement project or a new privacy revision.
        const privacy = await withCaptureImportRead(async () => {
          const projectId = await gatherProjectId(normalized)
          return (
            capture.privacy ??
            admitCapturePrivacy(
              config.walletDir,
              captureScope({ projectId, tool: normalized.tool }),
            )
          )
        })
        await previous
        await checkCaptureImportReservation()
        assertCapturePrivacy(privacy)
        if (
          config.incognito ||
          proxyCaptureIdentity(normalized, responseBody).requestDigest !== event.requestDigest
        )
          return
        return publishCaptureEvent(
          config.walletDir,
          event,
          () =>
            proxyCapturePlan(
              normalized,
              responseBody,
              config,
              event,
              capture.policyRevision ?? 'capture-hygiene-v1',
            ),
          {
            privacy,
            authorize: async (plan) => {
              await assertWalletRuntimeActivity(config.walletDir)
              if (config.incognito) throw new Error('capture_not_authorized')
              await capture.authorize?.(plan)
              if (config.incognito) throw new Error('capture_not_authorized')
            },
            afterOutput: capture.afterOutput,
          },
        )
      },
      runtime,
    )
    // Inline lexical registration can also take the wallet write lock. Finish it
    // before the next publisher observes the root. Deferred follow-up stays outside.
    if (!result?.ok) return result
    if (!capture.deferIndex) {
      for (const output of result.value.plan.outputs) {
        if (output.kind !== 'turn') continue
        await indexTurnPair(
          store,
          join(config.walletDir, output.path),
          output.content,
          config.walletDir,
        ).catch(() => {})
      }
    }
    return result
  } catch {
    // A failed observation is final. Never replay a refused response.
    return undefined
  } finally {
    // Early refusal must not let the next publisher overtake a live predecessor.
    await previous
    lane.size--
    if (!lane.size) proxyPublications.delete(runtime)
    release()
  }
}

export async function captureConversationOnce(
  normalized: NormalizedRequest,
  responseBody: Buffer,
  config: WalletConfig,
  store: QMDStore,
  capture: CaptureIntegration = {},
): Promise<void> {
  if (config.incognito) return
  return withWalletActivity(
    config.walletDir,
    'capture:proxy',
    async () => {
      const result = await publishProxyResponse(normalized, responseBody, config, store, capture)
      if (!result?.ok) {
        log.warn('Proxy capture not committed', { failureClass: 'capture_incomplete_or_filtered' })
        return
      }
      if (capture.onCommitted) capture.onCommitted(result.value)
      else await maybeTriggerExtraction(config.walletDir, store, config, result.value)
    },
    getStoreRuntime(store),
  )
}

async function proxyCapturePlan(
  normalized: NormalizedRequest,
  responseBody: Buffer,
  config: WalletConfig,
  event: { eventId: string; requestDigest: string },
  policyRevision: string | null,
): Promise<CapturePlan> {
  const projectId = await gatherProjectId(normalized)
  const parser = normalized.provider === 'anthropic' ? ingestAnthropicTrace : ingestOpenAITrace
  const parsed =
    config.capture.pipelineVersion === 'v2'
      ? parser({ requestBody: normalized.rawBody, responseBody, sourceTool: normalized.tool })
      : null
  const messages =
    normalized.systemPrompt !== null
      ? [{ role: 'system' as const, content: normalized.systemPrompt }, ...normalized.messages]
      : [...normalized.messages]
  const answer = parseAssistantResponse(responseBody, normalized.provider)
  if (answer) messages.push({ role: 'assistant', content: answer })
  const fallback = {
    messages: messages.map((message) => ({
      role: message.role,
      content: [{ type: 'text' as const, text: message.content }],
    })),
    systemPrompt: normalized.systemPrompt ?? '',
    systemPromptHash: computeContextFingerprint(normalized.systemPrompt),
    model: normalized.model,
    maxTokens: 0,
    streamResponse: false,
    rawRequest: normalized.rawBody,
    rawResponse: null,
    sourceTool: normalized.tool,
  }
  const trace = parsed?.ok ? parsed.value : fallback
  if (!classifyConversation(trace).keep) throw new Error('capture_classified_skip')
  const sanitized = sanitizeTrace(trace).trace
  const retained = traceMessagesToNormalized(sanitized.messages)
  const conversation: CapturedConversation = {
    id: event.eventId.replace('event_', 'conv_'),
    eventId: event.eventId,
    tool: normalized.tool,
    provider: normalized.provider,
    model: normalized.model,
    messages: retained,
    timestamp: normalized.timestamp,
    tokenEstimate: estimateMessagesTokens(retained),
    incognito: false,
    projectId,
  }
  const pairs = applyQualityGate(
    extractTurnPairs(
      sanitized.messages,
      conversation.tool,
      conversation.id,
      conversation.timestamp,
      computeContextFingerprint(sanitized.systemPrompt),
      projectId,
    ),
  ).map((pair) => ({
    ...pair,
    eventId: event.eventId,
    id:
      'turn_' +
      createHash('sha256')
        .update(JSON.stringify([event.eventId, pair.turnIndex]))
        .digest('hex'),
  }))
  return planConversationCapture(config.walletDir, conversation, pairs, {
    requestDigest: event.requestDigest,
    policyRevision,
  })
}

/** Counts are separate prepared inputs, never unique memories or delivery proof. */
export function formatPreparedContextStatus(stats: {
  sourceTurns: number
  ownerEntries?: number
  elapsedMs: number
  first?: boolean
}): string {
  const owners =
    stats.ownerEntries === undefined
      ? 'owner entry count unavailable'
      : `${stats.ownerEntries} owner ${stats.ownerEntries === 1 ? 'entry' : 'entries'}`
  return (
    (stats.first ? 'First context prepared' : 'Context prepared') +
    ': ' +
    stats.sourceTurns +
    ' source ' +
    (stats.sourceTurns === 1 ? 'turn' : 'turns') +
    '; ' +
    owners +
    ' (' +
    (stats.elapsedMs / 1000).toFixed(2) +
    's). Delivery and usefulness unverified.'
  )
}

export function createCaptureConversation(
  config: WalletConfig,
  store: QMDStore,
  capture: CaptureIntegration = {},
): NonNullable<ProxyDeps['captureConversation']> {
  return (normalized, responseBody) => {
    captureConversationOnce(normalized, responseBody, config, store, capture).catch(() => {})
  }
}

/** Do not allow root-completion hints to race the required startup sweep. */
export async function startCaptureDiscoveryAfter(
  runtime: WalletRuntime,
  discovery: CommittedCaptureDiscovery,
  initialize: () => Promise<void>,
): Promise<() => void> {
  await initialize()
  // A verified control request may close admission during startup. Never revive
  // discovery or intake after that cutoff.
  if (runtime.status().phase !== 'open') return () => {}
  const unsubscribe = runtime.onRootSettled((kind) => {
    if (kind === 'http:observe') discovery.jobCompleted('observation')
    else if (kind !== 'capture:discovery') discovery.jobCompleted()
  })
  discovery.resume()
  return unsubscribe
}

interface RuntimeTransport {
  close(callback: (error?: Error) => void): unknown
}
/** Register transport settlement as a resource so runtime.close's deadline covers
 * sockets/handlers as well as model/store disposal. The returned request-close
 * function stops listening promptly; it never claims that closure has finished. */
export async function registerDaemonTransports(
  runtime: WalletRuntime,
  servers: RuntimeTransport[],
): Promise<() => Promise<void>> {
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => {
    closing ??= Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve, reject) => {
            server.close((error) => {
              if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING')
                reject(error)
              else resolve()
            })
          }),
      ),
    ).then(() => {})
    return closing
  }
  await runtime.run('startup:http-resources', async () => {
    runtime.registerResource('daemon-http-transports', async () => {
      await close()
      return 'closed'
    })
  })
  return close
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export async function main(): Promise<void> {
  const configResult = await loadConfig()
  if (!configResult.ok) {
    throw new Error(`Failed to load config: ${configResult.error.message}`)
  }
  const config = configResult.value
  const runtime = await openWalletRuntime(config.walletDir, { mode: 'daemon' })
  try {
    await runtime.run('startup:privacy-mirror', () => bindOwnerPrivacyMirror(config, runtime))
  } catch (error) {
    // Await actual resource/owner cleanup; a failed close must not look released.
    await runtime.close()
    throw error
  }

  // "Start after 7+ days idle" personality line — check before servers start.
  const lastTurn = await getLastTurnDate(config.walletDir)
  if (lastTurn !== null) {
    const daysSince = (Date.now() - lastTurn.getTime()) / (1000 * 60 * 60 * 24)
    if (daysSince >= 7) {
      emit('Back. Did you miss me?')
    }
  }

  // A residency preference is not authorization or proof of an active model.
  const storeResult = await createWalletStore(config.walletDir, {
    modelsResident: config.retrieval.modelsResident,
    runtime,
  })
  if (!storeResult.ok) {
    await runtime.close().catch(() => {})
    throw new Error(`Failed to initialize QMD store: ${storeResult.error.message}`)
  }
  const store = storeResult.value
  const discovery = createCommittedCaptureDiscovery(config.walletDir, store, config, {
    runJob: runtime.createJobRunner('capture:discovery'),
    indexCapture: async (receipt) => {
      if (config.incognito) return
      for (const output of receipt.plan.outputs) {
        if (output.kind === 'turn')
          await indexTurnPair(
            store,
            join(config.walletDir, output.path),
            output.content,
            config.walletDir,
            { processing: true },
          )
      }
    },
  })
  const capture: CaptureIntegration = {
    authorize: async () => {
      await assertWalletRuntimeActivity(config.walletDir)
      if (config.incognito) throw new Error('capture_not_authorized')
    },
    policyRevision: 'capture-hygiene-v1',
    deferIndex: true,
    onCommitted: (receipt) => discovery.notify(receipt),
  }
  let unsubscribe = (): void => {}
  await runtime.run('startup:capture-discovery', async () => {
    runtime.registerResource('capture-discovery', async () => {
      discovery.stopScheduling()
      await discovery.settled()
      unsubscribe()
      return 'closed'
    })
  })

  const verbose = process.env.DHAKIRA_VERBOSE === '1'
  // Track first-preparation state (legacy marker name); never a delivery receipt.
  // after the marker has been confirmed present.
  let firstInjectionPending = await isFirstInjectionEver(config.walletDir)

  const deps: ProxyDeps & { runRequest: (work: () => Promise<void>) => Promise<void> } = {
    runRequest: (work) => runtime.run('http:proxy', work),
    injectMemories: createProxyRecall({
      config,
      store,
      runtime,
      onPrepared: async (result) => {
        // This is preparation, not proof of upstream acceptance or client use.
        // The legacy marker filename is retained; its meaning is preparation only.
        const first = firstInjectionPending
        firstInjectionPending = false
        if (first) await markFirstInjectionDone(config.walletDir).catch(() => {})
        emit(
          `${fmtTime()} ${formatPreparedContextStatus({
            sourceTurns: result.turnCount,
            ownerEntries: result.receipt?.includedClaimIds?.length,
            elapsedMs: result.elapsedMs,
            first,
          })}`,
        )
        if (verbose)
          emit(
            formatRecallDiagnostics({
              retrievedTurns: result.receipt?.retrievedTurnCount ?? result.turns.length,
              includedTurns: result.turnCount,
              elapsedMs: result.elapsedMs,
            }),
          )
      },
    }),

    captureConversation: createCaptureConversation(config, store, capture),
  }

  const proxyServer = createProxyServer(config, deps)
  const dashboardServer = createDashboardServer(config, store, { runtime, capture })
  const closeTransports = await registerDaemonTransports(runtime, [proxyServer, dashboardServer])

  const pidFile = join(config.walletDir, '.pid')
  let control: DaemonControl | undefined
  const shutdownOwned = async (): Promise<void> => {
    discovery.stopScheduling()
    stopReconciliation(store)
    void closeTransports().catch(() => {})
    await runtime.close()
    // Never write/unlink advisory breadcrumbs after releasing ownership; a
    // successor may already own this path. Missing .pid is never close proof.
  }
  const onIncomplete = (code: string): void => {
    log.error('Shutdown incomplete; inspect runtime ownership before recovery', { code })
    process.exitCode = 1
  }

  // v0.3.1 (D6): one forget sweep at daemon start — model-free, laptop-safe —
  // so TTLs fire even on a wallet that never triggers extraction. Non-fatal.
  try {
    unsubscribe = await startCaptureDiscoveryAfter(runtime, discovery, async () => {
      // Preserve the accounting even if the enclosing activity/lease later rejects.
      let startupForgetResult: ForgetResult | undefined
      await runtime
        .run('startup:forget', () =>
          withWalletWriteLock(config.walletDir, async () => {
            startupForgetResult = await runForget(config.walletDir, store)
            return startupForgetResult
          }),
        )
        .then((result) => reportStartupForget(result))
        .catch((error: unknown) => reportStartupForget(startupForgetResult, error))
      // Publish verified control before activating any background controller or
      // content listener. A failed publication must not expose an un-stoppable
      // daemon or let a CLI fatal exit interrupt accepted content work.
      control = await startDaemonControl(runtime, {
        shutdown: shutdownOwned,
        onClosed: () =>
          emit(
            'Runtime owner released after registered drain. Process exit and maintenance closure are not established.',
          ),
        onIncomplete,
      })
      process.on('SIGINT', control.requestStop)
      process.on('SIGTERM', control.requestStop)
    })
    if (runtime.status().phase !== 'open') return
    // Keep the first hook from competing with the initial lexical scan. The
    // verified stop path is already live. A drain during this await must not
    // reopen either listener. Settlement is not proof of a successful index.
    await startReconciliation(store).settled()
  } catch (error) {
    // Cleanup is owned and real-completion based, including previously admitted
    // startup work. A reporting timer does not cancel that work or clear owner.
    const deadline = setTimeout(() => onIncomplete('WALLET_DRAIN_PENDING'), 30_000)
    try {
      if (control) {
        control.requestStop()
        await runtime.close()
      } else {
        runtime.beginDrain()
        await shutdownOwned()
      }
    } catch (closeError) {
      onIncomplete(
        closeError instanceof WalletRuntimeError ? closeError.code : 'SHUTDOWN_INCOMPLETE',
      )
    } finally {
      clearTimeout(deadline)
    }
    throw error
  }
  if (runtime.status().phase !== 'open') return

  emit('  Search: local keywords. Optional model search is not active.')

  proxyServer.listen(config.proxy.port, config.proxy.host, () => {
    emit(`\n  Proxy listening on http://${config.proxy.host}:${config.proxy.port}`)
  })

  dashboardServer.listen(config.dashboard.port, config.dashboard.host, async () => {
    await runtime
      .run('daemon:ready', () => writeFile(pidFile, String(process.pid), 'utf8'))
      .catch(() => {})
    if (runtime.status().phase !== 'open') return
    emit(`  Dashboard at http://${config.dashboard.host}:${config.dashboard.port}`)
    emit(
      config.incognito
        ? '\n  Ready. Automatic memory is paused.\n'
        : '\n  Ready. Capture is available; context delivery remains unverified.\n',
    )
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    log.error('Fatal error', { failureClass: 'daemon_start_failed' })
    process.exit(1)
  })
}
