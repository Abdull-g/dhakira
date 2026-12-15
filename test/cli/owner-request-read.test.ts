import type { FileHandle } from 'node:fs/promises'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runOwnerCommand } from '../../src/cli-owner.js'

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})
const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
const limit = 128 * 1024
let base: string, input: string
let chunk = limit + 1,
  growAfterStat = false,
  throwRead = false
const handles: FileHandle[] = []
const reads: Array<{ length: number; position: number; bytesRead: number; capacity: number }> = []
const body = {
  kind: 'retire',
  projectId: 'explicit:shop',
  target: { kind: 'turn', id: 'turn_one', revision: 'f'.repeat(64) },
  note: 'synthetic Arabic العربية',
}
const raw = JSON.stringify(body)
beforeEach(async () => {
  base = await actual.realpath(await actual.mkdtemp(join(tmpdir(), 'owner-request-read-')))
  input = join(base, 'request.json')
  chunk = limit + 1
  growAfterStat = false
  throwRead = false
  handles.length = 0
  reads.length = 0
  vi.mocked(fs.open).mockImplementation(async (...args: Parameters<typeof actual.open>) => {
    const h = await actual.open(...args)
    if (String(args[0]) !== input) return h
    handles.push(h)
    const stat = h.stat.bind(h)
    h.stat = (async (...values: Parameters<typeof h.stat>) => {
      const info = await stat(...values)
      if (growAfterStat) {
        growAfterStat = false
        await actual.appendFile(input, ' '.repeat(limit))
      }
      return info
    }) as typeof h.stat
    const nativeRead = h.read.bind(h)
    h.read = (async (buffer: Buffer, offset: number, length: number, position: number) => {
      if (throwRead) throw Object.assign(new Error('PRIVATE-READ-ERROR'), { code: 'EIO' })
      const result = await nativeRead(buffer, offset, Math.min(length, chunk), position)
      reads.push({ length, position, bytesRead: result.bytesRead, capacity: buffer.length })
      return result
    }) as typeof h.read
    return h
  })
})
afterEach(async () => {
  vi.mocked(fs.open).mockImplementation(actual.open)
  // Real descriptor closure, not an empty observation or mock close claim.
  expect(handles).toHaveLength(1)
  expect(handles.every((handle) => handle.fd === -1)).toBe(true)
  await actual.rm(base, { recursive: true, force: true })
})
function deps() {
  return {
    port: 4101,
    fetch: vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            operationId: 'op_' + 'a'.repeat(32),
            previewDigest: 'b'.repeat(64),
          }),
        ),
    ),
    output: vi.fn(),
    error: vi.fn(),
  }
}
describe('bounded complete owner request-file decoding', () => {
  it('collects native short reads including split UTF-8 before parsing one JSON request', async () => {
    await actual.writeFile(input, raw)
    chunk = 3
    const d = deps()
    expect(await runOwnerCommand(['preview', input], d)).toBe(0)
    expect(d.fetch).toHaveBeenCalledOnce()
    expect(JSON.parse(String(d.fetch.mock.calls[0]?.[1]?.body))).toEqual(body)
    expect(reads.at(-1)?.bytesRead).toBe(0)
    expect(reads.every((read) => read.capacity === limit + 1)).toBe(true)
    expect(reads.reduce((total, read) => total + read.bytesRead, 0)).toBe(Buffer.byteLength(raw))
  })
  it('does not accept a valid JSON prefix while silently ignoring later invalid bytes', async () => {
    await actual.writeFile(input, raw + ' PRIVATE-INVALID-TRAILER')
    chunk = Buffer.byteLength(raw)
    const d = deps()
    expect(await runOwnerCommand(['preview', input], d)).toBe(2)
    expect(d.fetch).not.toHaveBeenCalled()
    expect(JSON.stringify(d.error.mock.calls)).not.toContain('PRIVATE-INVALID-TRAILER')
  })
  it('accepts the exact byte cap without growing the allocation', async () => {
    await actual.writeFile(input, raw + ' '.repeat(limit - Buffer.byteLength(raw)))
    const d = deps()
    expect(await runOwnerCommand(['preview', input], d)).toBe(0)
    expect(reads.reduce((total, read) => total + read.bytesRead, 0)).toBe(limit)
    expect(reads.every((read) => read.capacity === limit + 1)).toBe(true)
  })
  it('rejects growth past the cap after stat with at most cap-plus-one actual bytes', async () => {
    await actual.writeFile(input, raw)
    growAfterStat = true
    const d = deps()
    expect(await runOwnerCommand(['preview', input], d)).toBe(2)
    expect(d.fetch).not.toHaveBeenCalled()
    expect(reads.reduce((total, read) => total + read.bytesRead, 0)).toBe(limit + 1)
    expect(reads.every((read) => read.capacity === limit + 1)).toBe(true)
  })
  it('closes the real descriptor on an injected read failure without leaking error text', async () => {
    await actual.writeFile(input, raw)
    throwRead = true
    const d = deps()
    expect(await runOwnerCommand(['preview', input], d)).toBe(2)
    expect(d.fetch).not.toHaveBeenCalled()
    expect(JSON.stringify(d.error.mock.calls)).not.toContain('PRIVATE-READ-ERROR')
  })
  it('stops on empty EOF instead of spinning or sending an empty request', async () => {
    await actual.writeFile(input, '')
    const d = deps()
    expect(await runOwnerCommand(['preview', input], d)).toBe(2)
    expect(reads).toHaveLength(1)
    expect(reads[0]?.bytesRead).toBe(0)
    expect(d.fetch).not.toHaveBeenCalled()
  })
})
