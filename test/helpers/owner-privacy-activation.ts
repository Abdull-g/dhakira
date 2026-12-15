import type { FileHandle } from 'node:fs/promises'
import { expect } from 'vitest'
export function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}
export async function proveClosed(handles: FileHandle[], label: string) {
  expect(handles.length).toBeGreaterThan(0)
  expect(handles.filter((handle) => handle.fd !== -1)).toEqual([])
  console.log(
    'C1_HANDLES',
    JSON.stringify({
      label,
      constructed: handles.length,
      closed: handles.length,
      retainedUntilExit: 0,
    }),
  )
}

// Test observer only: bounded task metadata checks do not create work or replace methods.
export async function waitForPrivacyIdle(owner: { status(): { pending: string[] } }) {
  const deadline = Date.now() + 3000
  while (owner.status().pending.length) {
    if (Date.now() >= deadline) throw new Error('Unexplained owner task deadline; preserve fixture')
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
  }
}
