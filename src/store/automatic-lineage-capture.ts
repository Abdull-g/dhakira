// Bounded read-side ledger verification. Reuse pure capture normalization, not its
// filesystem reader; every retained output passes through the shared byte budget.
import { type CapturePlan, type CapturePlanInput, createCapturePlan } from '../capture/commit.js'
import { type AutomaticReadBudget, lineageFail, lineageObject } from './automatic-lineage.js'
import { factVersion } from './fact-repository.js'

export async function readBoundedLineageCapture(
  walletDir: string,
  eventId: string,
  budget: AutomaticReadBudget,
): Promise<CapturePlan> {
  if (!/^event_(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(eventId))
    lineageFail('automatic_capture_invalid')
  const raw = await budget.read(walletDir, `sources/capture-plans/${eventId}.json`)
  if (raw === null) lineageFail('automatic_capture_missing')
  const stored = lineageObject(JSON.parse(raw))
  if (!Array.isArray(stored.outputs)) lineageFail('automatic_capture_invalid')
  const outputs = stored.outputs.map((value) => {
    const output = lineageObject(value)
    return { kind: output.kind, id: output.id, path: output.path, content: output.content }
  })
  // Normalizer checks identity/scope/frontmatter/paths/content/caps. Serialization
  // equality additionally checks persisted hashes, byte counts and unknown fields.
  const plan = createCapturePlan({ ...stored, outputs } as unknown as CapturePlanInput)
  if (plan.eventId !== eventId || `${JSON.stringify(plan)}\n` !== raw)
    lineageFail('automatic_capture_invalid')
  const marker = await budget.read(walletDir, `sources/captures/${eventId}.json`)
  const expectedMarker = {
    schemaVersion: 1,
    eventId,
    planHash: factVersion(raw),
    outputs: plan.outputs.map(({ kind, id, path, sha256, bytes }) => ({
      kind,
      id,
      path,
      sha256,
      bytes,
    })),
  }
  if (marker !== `${JSON.stringify(expectedMarker)}\n`)
    lineageFail('automatic_capture_pending_or_corrupt')
  for (const output of plan.outputs) {
    const content = await budget.read(walletDir, output.path)
    if (
      content === null ||
      Buffer.byteLength(content) !== output.bytes ||
      factVersion(content) !== output.sha256
    )
      lineageFail('automatic_capture_output_corrupt')
  }
  return plan
}
