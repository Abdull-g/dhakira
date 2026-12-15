// Models propose decisions against server-issued, scoped canonical candidates.
import type { QMDStore } from '@tobilu/qmd'
import type { WalletConfig } from '../config/schema.js'
import type { Result } from '../proxy/types.js'
import { assertProcessingPrivacy, withProcessingActivity } from '../store/automatic-privacy.js'
import { authorizeFact, type CanonicalFact, type FactRepository } from '../store/fact-repository.js'
import { extractContent, resolveExtractor } from './extract.js'
import { fillTemplate, UPDATE_PROMPT } from './prompts.js'
import type { ExtractedFact, UpdateAction } from './types.js'

export interface UpdateContext {
  repository: FactRepository
  /** Exact source scope. No automatic project-to-global applicability promotion. */
  projectId: string
}

function normalized(text: string): string {
  return text.trim().replace(/\s+/g, ' ')
}

function tokens(text: string): Set<string> {
  return new Set(text.toLocaleLowerCase('en-US').match(/[\p{L}\p{N}_]+/gu) ?? [])
}

/** Unicode lexical nomination only, never an equivalence/authorization test. */
function nominate(fact: ExtractedFact, records: CanonicalFact[]): CanonicalFact[] {
  const query = tokens(fact.text)
  return records
    .map((record) => ({
      record,
      score: [...tokens(record.text)].filter((t) => query.has(t)).length,
    }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.record.id.localeCompare(b.record.id))
    .slice(0, 5)
    .map(({ record }) => record)
}

// Pace real model decisions, not deterministic ADD/exact-duplicate paths. The
// repository is run-scoped, so this weak map cannot retain wallets indefinitely.
const lastModelCall = new WeakMap<FactRepository, number>()
async function paceModelCall(repository: FactRepository): Promise<void> {
  const wait = (lastModelCall.get(repository) ?? 0) + 2000 - Date.now()
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
  lastModelCall.set(repository, Date.now())
}

async function decideAction(
  fact: ExtractedFact,
  config: WalletConfig['extraction'],
  ctx: UpdateContext,
): Promise<UpdateAction> {
  const records = await ctx.repository.listActive(ctx.projectId)
  const duplicate = records.find((r) => normalized(r.text) === normalized(fact.text))
  if (duplicate) {
    return {
      action: 'NOOP',
      reason: 'Exact active fact already captured in this scope',
      target: authorizeFact(duplicate),
    }
  }
  const candidates = nominate(fact, records)
  if (candidates.length === 0) return { action: 'ADD', fact }
  const prompt = fillTemplate(UPDATE_PROMPT, {
    new_fact: JSON.stringify({
      category: fact.category,
      confidence: fact.confidence,
      text: fact.text,
    }),
    existing_memories: JSON.stringify(
      candidates.map((r, i) => ({
        targetId: `candidate_${i + 1}`,
        text: r.text,
        protected: r.metadata.authority === 'owner-confirmed',
      })),
    ),
  })
  assertProcessingPrivacy(true)
  await paceModelCall(ctx.repository)
  assertProcessingPrivacy(true)
  const response = await resolveExtractor(config).extract([{ role: 'user', content: prompt }])
  assertProcessingPrivacy(true)
  if (!response.ok) throw new Error('Update model failed; input remains retryable')
  const content = extractContent(response.value)
  if (!content.ok) throw new Error('Empty update decision')
  const cleaned = content.value.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/, '$1')
  let decision: unknown
  try {
    decision = JSON.parse(cleaned)
  } catch {
    throw new Error('Malformed update decision JSON')
  }
  if (!decision || typeof decision !== 'object' || Array.isArray(decision))
    throw new Error('Invalid update decision')
  const obj = decision as Record<string, unknown>
  // Never coerce a model operation: ['NOOP'] is not NOOP, even though String()
  // would make it pass an enum check and later fall through to supersession.
  if (
    typeof obj.action !== 'string' ||
    !['ADD', 'UPDATE', 'INVALIDATE', 'NOOP'].includes(obj.action)
  ) {
    throw new Error('Update action must be a literal supported string')
  }
  if (obj.action === 'ADD') return { action: 'ADD', fact }
  // Only server-issued handles in THIS prompt are resolvable. Canonical IDs
  // are resolved below, never interpreted from model output or indexed slugs.
  const candidate = candidates.find((_record, i) => obj.targetId === `candidate_${i + 1}`)
  if (!candidate) throw new Error('Update target was not an authorized candidate')
  if (obj.action !== 'NOOP' && candidate.metadata.authority === 'owner-confirmed') {
    throw new Error('Owner-confirmed fact requires explicit owner correction')
  }
  const target = authorizeFact(candidate)
  await ctx.repository.validate(target, ctx.projectId)
  if (obj.action === 'NOOP')
    return { action: 'NOOP', reason: 'Existing authorized fact covers assertion', target }
  return { action: obj.action as 'UPDATE' | 'INVALIDATE', fact, targetId: target.id, target }
}

/**
 * Decision-only seam. The runner calls this once per fact, persists/applies its
 * decision, then reads the next canonical view. Batched callers must provide
 * their own application overlay; this function cannot promise read-your-writes.
 * QMD is retained in the signature for existing callers, but is not an authority.
 */
async function processUpdatesOwned(
  facts: ExtractedFact[],
  _store: QMDStore,
  config: WalletConfig['extraction'],
  ctx?: UpdateContext,
): Promise<Result<UpdateAction[]>> {
  try {
    if (!ctx?.repository || !ctx.projectId?.trim())
      throw new Error('Update requires canonical repository and explicit source scope')
    const actions: UpdateAction[] = []
    for (let i = 0; i < facts.length; i++) {
      actions.push(await decideAction(facts[i], config, ctx))
    }
    assertProcessingPrivacy(true)
    return { ok: true, value: actions }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error : new Error('Update decision failed'),
    }
  }
}

export async function processUpdates(
  facts: ExtractedFact[],
  store: QMDStore,
  config: WalletConfig['extraction'],
  ctx?: UpdateContext,
): Promise<Result<UpdateAction[]>> {
  if (!ctx?.repository)
    return {
      ok: false,
      error: new Error('Update requires canonical repository and explicit source scope'),
    }
  try {
    return await withProcessingActivity(ctx.repository.walletDir, () =>
      processUpdatesOwned(facts, store, config, ctx),
    )
  } catch {
    return { ok: false, error: new Error('Automatic processing held by privacy policy') }
  }
}
