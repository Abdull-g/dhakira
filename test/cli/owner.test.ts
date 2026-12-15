import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runOwnerCommand } from '../../src/cli-owner.ts'

let dir: string
const id = `op_${'1'.repeat(32)}`
const digest = 'b'.repeat(64)
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dhakira-owner-cli-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})
function deps(body: unknown = { status: 'ready' }, status = 200) {
  return {
    port: 4101,
    fetch: vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status })),
    output: vi.fn(),
    error: vi.fn(),
  }
}
describe('daemon-only owner CLI', () => {
  it('explains the two-phase command without opening a store or sending a request', async () => {
    const d = deps()
    expect(await runOwnerCommand([], d)).toBe(0)
    expect(d.output.mock.calls[0]?.[0]).toContain('--confirm')
    expect(d.fetch).not.toHaveBeenCalled()
  })
  it('inspects a frozen operation through loopback without mutating it', async () => {
    const d = deps({ status: 'applying', preview: { operationId: id } })
    expect(await runOwnerCommand(['operation', id], d)).toBe(0)
    expect(d.fetch).toHaveBeenCalledWith(
      `http://127.0.0.1:4101/api/lifecycle/operations/${id}`,
      expect.objectContaining({
        method: 'GET',
        redirect: 'error',
        headers: expect.objectContaining({ 'X-Dhakira-Client': 'cli' }),
      }),
    )
  })
  it('never substitutes a new preview on confirmation', async () => {
    const d = deps({ state: 'complete', durable: true, operationId: id })
    expect(await runOwnerCommand(['commit', id, digest, '--confirm'], d)).toBe(0)
    expect(JSON.parse(String(d.fetch.mock.calls[0]?.[1]?.body))).toEqual({
      operationId: id,
      previewDigest: digest,
      confirmation: 'apply',
    })
    expect(d.fetch).toHaveBeenCalledTimes(1)
  })
  it.each([
    ['commit', id, digest],
    ['commit', id, digest, '--yes'],
    ['commit', '../unsafe', digest, '--confirm'],
    ['enable'],
    ['operation', 'unknown'],
    ['inspect', 'claim', '../config'],
    ['list', 'claims'],
  ])('rejects malformed or unconfirmed command %j', async (...args) => {
    const d = deps()
    expect(await runOwnerCommand(args, d)).toBe(2)
    expect(d.fetch).not.toHaveBeenCalled()
  })
  it('requires the explicit legacy-omission acknowledgment', async () => {
    const d = deps()
    expect(await runOwnerCommand(['enable', '--acknowledge-legacy-omission'], d)).toBe(0)
    expect(JSON.parse(String(d.fetch.mock.calls[0]?.[1]?.body))).toMatchObject({
      acknowledgeLegacyOmission: true,
    })
  })
  it('encodes the project as a value, not a new URL or query option', async () => {
    const d = deps()
    expect(await runOwnerCommand(['list', 'turn', 'explicit:shop&limit=999'], d)).toBe(0)
    const url = new URL(String(d.fetch.mock.calls[0]?.[0]))
    expect(url.hostname).toBe('127.0.0.1')
    expect(url.searchParams.get('projectId')).toBe('explicit:shop&limit=999')
    expect(url.searchParams.get('limit')).toBeNull()
  })
  it('loads bounded owner-supplied preview JSON but does not commit it', async () => {
    const file = join(dir, 'input.json')
    await writeFile(file, JSON.stringify({ kind: 'retire', target: { id: 'turn_test' } }))
    const d = deps({ operationId: id, previewDigest: digest })
    expect(await runOwnerCommand(['preview', file], d)).toBe(0)
    expect(d.fetch).toHaveBeenCalledTimes(1)
    expect(d.fetch.mock.calls[0]?.[0]).toContain('/preview')
  })
  it('rejects oversized, invalid and symlinked preview input without echoing it', async () => {
    const file = join(dir, 'input.json')
    const d = deps()
    await writeFile(file, 'PRIVATE MALFORMED INPUT')
    expect(await runOwnerCommand(['preview', file], d)).toBe(2)
    expect(JSON.stringify(d.error.mock.calls)).not.toContain('PRIVATE MALFORMED INPUT')
    await writeFile(file, 'x'.repeat(128 * 1024 + 1))
    expect(await runOwnerCommand(['preview', file], d)).toBe(2)
    await symlink(file, join(dir, 'link.json'))
    expect(await runOwnerCommand(['preview', join(dir, 'link.json')], d)).toBe(2)
    expect(d.fetch).not.toHaveBeenCalled()
  })
  it('reports partial effects as nonzero with the same inspectable receipt', async () => {
    const d = deps({ operationId: id, state: 'partial', durable: false })
    expect(await runOwnerCommand(['commit', id, digest, '--confirm'], d)).toBe(1)
    expect(JSON.parse(d.output.mock.calls[0]?.[0] ?? '{}')).toMatchObject({
      operationId: id,
      state: 'partial',
    })
  })
  it('never automatically retries an unknown commit outcome or logs the error body', async () => {
    const d = deps()
    d.fetch.mockRejectedValue(new Error('PRIVATE TRANSPORT PAYLOAD'))
    expect(await runOwnerCommand(['commit', id, digest, '--confirm'], d)).toBe(1)
    expect(d.fetch).toHaveBeenCalledTimes(1)
    expect(d.output).not.toHaveBeenCalled()
    expect(JSON.stringify(d.error.mock.calls)).not.toContain('PRIVATE TRANSPORT PAYLOAD')
    expect(d.error.mock.calls[0]?.[0]).toContain('No direct-wallet fallback')
  })
  it('does not follow redirects or echo server exception text', async () => {
    const d = deps({ error: 'PRIVATE SERVER DATA', code: 'writer_busy' }, 503)
    expect(await runOwnerCommand(['pending'], d)).toBe(1)
    expect(d.error.mock.calls[0]?.[0]).toContain('writer_busy')
    expect(JSON.stringify(d.error.mock.calls)).not.toContain('PRIVATE SERVER DATA')
  })
  it('bounds response size and rejects an invalid port before transport', async () => {
    const d = deps()
    d.fetch.mockResolvedValue(new Response('x'.repeat(2 * 1024 * 1024 + 1)))
    expect(await runOwnerCommand(['pending'], d)).toBe(1)
    d.fetch.mockClear()
    expect(await runOwnerCommand(['pending'], { ...d, port: 0 })).toBe(1)
    expect(d.fetch).not.toHaveBeenCalled()
  })
  it('paginates without implying that the first page is the whole wallet', async () => {
    const d = deps({ items: [], nextOffset: 100, truncated: false })
    expect(await runOwnerCommand(['list', 'claim', '-', '50'], d)).toBe(0)
    const url = new URL(String(d.fetch.mock.calls[0]?.[0]))
    expect(url.searchParams.get('offset')).toBe('50')
    expect(url.searchParams.has('projectId')).toBe(false)
    d.fetch.mockClear()
    expect(await runOwnerCommand(['list', 'claim', '-', '-1'], d)).toBe(2)
    expect(d.fetch).not.toHaveBeenCalled()
  })
  it.each([
    {},
    { ok: false },
    { operationId: id, state: 'complete' },
    { operationId: id, state: 'applying', durable: true },
    { operationId: `op_${'2'.repeat(32)}`, state: 'complete', durable: true },
  ])('does not treat a malformed or mismatched 2xx commit receipt as success', async (body) => {
    const d = deps(body)
    expect(await runOwnerCommand(['commit', id, digest, '--confirm'], d)).toBe(1)
    expect(d.fetch).toHaveBeenCalledTimes(1)
    expect(d.output).not.toHaveBeenCalled()
  })
})
