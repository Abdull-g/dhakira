import type { IncomingMessage } from 'node:http'

export const MAX_API_BODY_BYTES = 1024 * 1024
export const API_BODY_TIMEOUT_MS = 10_000

export class RequestBodyError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message)
    this.name = 'RequestBodyError'
  }
}

/** Drain without buffering, but retain disposal ownership until end or transport close. */
function discardBody(req: IncomingMessage): void {
  if (req.closed || req.readableEnded) return
  const socket = req.socket
  // An aborted request can emit its error after the reader has already rejected.
  const onError = (): void => {}
  const cleanup = (): void => {
    req.off('error', onError)
    req.off('end', cleanup)
    req.off('close', cleanup)
    socket?.off('close', onSocketClose)
  }
  const onSocketClose = (): void => {
    // Destroying a live transport could reset the response before its 413 flushes.
    // Node may detach an unfinished request when the response finishes, leaving
    // it outside the socket's normal abort cleanup. Close that real stream here.
    if (!req.destroyed) req.destroy()
  }
  req.on('error', onError)
  req.once('end', cleanup)
  req.once('close', cleanup)
  socket?.once('close', onSocketClose)
  if (socket?.closed) onSocketClose()
  req.resume()
}

/** Bound both declared and chunked bodies; discard overflow without buffering it. */
export async function readBody(req: IncomingMessage): Promise<string> {
  const length = req.headers['content-length']
  if (typeof length === 'string' && Number(length) > MAX_API_BODY_BYTES) {
    discardBody(req)
    throw new RequestBodyError(413, 'Request body exceeds 1 MiB')
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let bytes = 0
    const cleanup = (): void => {
      clearTimeout(timer)
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('aborted', onAborted)
    }
    const fail = (error: Error): void => {
      cleanup()
      chunks.length = 0
      discardBody(req)
      reject(error)
    }
    const onData = (chunk: Buffer | string): void => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buffer.length
      if (bytes > MAX_API_BODY_BYTES) {
        fail(new RequestBodyError(413, 'Request body exceeds 1 MiB'))
        return
      }
      chunks.push(buffer)
    }
    const onEnd = (): void => {
      cleanup()
      resolve(Buffer.concat(chunks, bytes).toString('utf8'))
    }
    const onError = (error: Error): void => fail(error)
    const onAborted = (): void => fail(new RequestBodyError(400, 'Request body interrupted'))
    const timer = setTimeout(() => {
      fail(new RequestBodyError(408, 'Request body timed out'))
    }, API_BODY_TIMEOUT_MS)
    timer.unref()
    req.on('data', onData)
    req.once('end', onEnd)
    req.once('error', onError)
    req.once('aborted', onAborted)
  })
}
