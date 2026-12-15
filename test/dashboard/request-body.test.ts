import type { IncomingMessage } from 'node:http'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  API_BODY_TIMEOUT_MS,
  MAX_API_BODY_BYTES,
  readBody,
} from '../../src/dashboard/request-body.ts'

function stream(headers: Record<string, string> = {}): IncomingMessage & PassThrough {
  return Object.assign(new PassThrough(), { headers }) as IncomingMessage & PassThrough
}
afterEach(() => vi.useRealTimers())

describe('bounded API body reader', () => {
  it('reads a bounded UTF-8 body without changing it', async () => {
    const req = stream()
    const result = readBody(req)
    req.end('{"text":"ذاكرة"}')
    expect(await result).toBe('{"text":"ذاكرة"}')
  })
  it('rejects a declared oversized body before allocating its contents', async () => {
    const req = stream({ 'content-length': String(MAX_API_BODY_BYTES + 1) })
    await expect(readBody(req)).rejects.toMatchObject({ statusCode: 413 })
    req.end()
  })
  it('enforces the same byte cap for chunked transfer and releases listeners', async () => {
    const req = stream()
    const result = readBody(req)
    const assertion = expect(result).rejects.toMatchObject({ statusCode: 413 })
    req.write(Buffer.alloc(MAX_API_BODY_BYTES / 2))
    req.end(Buffer.alloc(MAX_API_BODY_BYTES / 2 + 1))
    await assertion
    expect(req.listenerCount('data')).toBe(0)
  })
  it('accepts exactly the byte limit', async () => {
    const req = stream()
    const result = readBody(req)
    req.end(Buffer.alloc(MAX_API_BODY_BYTES, 'x'))
    expect((await result).length).toBe(MAX_API_BODY_BYTES)
  })
  it('bounds slow/incomplete body reads', async () => {
    vi.useFakeTimers()
    const req = stream()
    const result = readBody(req)
    const assertion = expect(result).rejects.toMatchObject({ statusCode: 408 })
    await vi.advanceTimersByTimeAsync(API_BODY_TIMEOUT_MS)
    await assertion
    req.end()
  })
  it('rejects interrupted bodies rather than parsing a partial request', async () => {
    const req = stream()
    const result = readBody(req)
    const assertion = expect(result).rejects.toMatchObject({ statusCode: 400 })
    req.emit('aborted')
    req.emit('error', new Error('connection reset after abort'))
    await assertion
    req.end()
  })
})
