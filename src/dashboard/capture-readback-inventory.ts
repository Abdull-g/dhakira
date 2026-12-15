// Reverse witnesses prevent metadata stripping from downgrading known capture
// outputs. This inventory is read-only and is never proof of capture completion.
import { lstat, opendir } from 'node:fs/promises'
import { join } from 'node:path'
import { readCapturePlan } from '../capture/commit.js'
import { containedPath } from '../utils/atomic-file.js'

export const CAPTURE_WITNESS_LIMITS = Object.freeze({
  entries: 1024,
  members: 4096,
  planBytes: 32 * 1024 * 1024,
})
const EVENT_FILE = /^event_(?:[a-f0-9]{32}|[a-f0-9]{64})[.]json$/
export interface CaptureWitnessInventory {
  ids: Set<string>
  paths: Set<string>
  complete: boolean
  limited: boolean
  scannedEntries: number
  omittedEntries: number
}
interface InventoryContext {
  walletDir: string
  result: CaptureWitnessInventory
  validPlans: Set<string>
  planBytes: number
}
function omit(context: InventoryContext, limited = false): void {
  context.result.complete = false
  context.result.omittedEntries++
  if (limited) context.result.limited = true
}
function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}
async function directory(root: string, name: 'capture-plans' | 'captures'): Promise<string> {
  let path = root
  for (const part of ['', 'sources', name]) {
    path = join(path, part)
    const info = await lstat(path)
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error('capture_inventory_unavailable')
  }
  return path
}

async function planWitness(context: InventoryContext, eventId: string): Promise<void> {
  try {
    const path = await containedPath(
      context.walletDir,
      'sources/capture-plans/' + eventId + '.json',
    )
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink()) {
      omit(context)
      return
    }
    if (context.planBytes + info.size > CAPTURE_WITNESS_LIMITS.planBytes) {
      omit(context, true)
      return
    }
    // Low-level validation remains authoritative (canonical serialization, hashes,
    // safe bounded reads and output metadata). A valid plan is only a witness.
    const plan = await readCapturePlan(context.walletDir, eventId)
    if (!plan.ok || !plan.value) {
      context.planBytes += info.size
      omit(context)
      return
    }
    // Recount authoritative returned bytes. A concurrently changed plan can exceed
    // the inventory target by at most one low-level bounded serialized plan.
    context.planBytes += Buffer.byteLength(JSON.stringify(plan.value), 'utf8') + 1
    context.validPlans.add(eventId)
    for (const output of plan.value.outputs) {
      if (output.kind !== 'turn') continue
      if (context.result.ids.size >= CAPTURE_WITNESS_LIMITS.members) {
        omit(context, true)
        return
      }
      context.result.ids.add(output.id)
      context.result.paths.add(output.path)
    }
  } catch {
    omit(context)
  }
}

async function scan(context: InventoryContext, name: 'capture-plans' | 'captures'): Promise<void> {
  try {
    const path = await directory(context.walletDir, name)
    const entries = await opendir(path)
    for await (const entry of entries) {
      if (context.result.scannedEntries >= CAPTURE_WITNESS_LIMITS.entries) {
        omit(context, true)
        return
      }
      context.result.scannedEntries++
      if (!entry.isFile() || !EVENT_FILE.test(entry.name)) {
        omit(context)
        continue
      }
      const eventId = entry.name.slice(0, -5)
      if (name === 'capture-plans') await planWitness(context, eventId)
      // Orphan/unreadable plans mean marker membership cannot be ruled out. Never
      // decode an unvalidated marker into invented turn provenance.
      else if (!context.validPlans.has(eventId)) omit(context)
    }
  } catch (error) {
    if (!missing(error)) omit(context)
  }
}

/** Bounded reverse membership for ambiguous legacy candidates; never a migration. */
export async function inspectCaptureWitnesses(walletDir: string): Promise<CaptureWitnessInventory> {
  const context: InventoryContext = {
    walletDir,
    result: {
      ids: new Set(),
      paths: new Set(),
      complete: true,
      limited: false,
      scannedEntries: 0,
      omittedEntries: 0,
    },
    validPlans: new Set(),
    planBytes: 0,
  }
  await scan(context, 'capture-plans')
  await scan(context, 'captures')
  return context.result
}
