import { request, type Server } from 'node:http'
import type { QMDStore } from '@tobilu/qmd'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WalletConfig } from '../../src/config/schema.ts'

vi.mock('../../src/dashboard/api.js', () => ({
  createApiHandler: () => async (_req: unknown, res: { end: (text: string) => void }) =>
    res.end('private API'),
}))
const { createDashboardServer } = await import('../../src/dashboard/server.ts')
let server: Server | undefined
function config(host = '127.0.0.1'): WalletConfig {
  return { dashboard: { host, port: 0 } } as WalletConfig
}
afterEach(async () => {
  if (server?.listening) await new Promise<void>((resolve) => server?.close(() => resolve()))
  server = undefined
})
async function get(path: string, host?: string): Promise<{ status: number; body: string }> {
  const address = server?.address()
  if (!address || typeof address === 'string') throw new Error('missing listener')
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port: address.port, path, headers: host ? { Host: host } : {} },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          body += chunk
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      },
    )
    req.on('error', reject)
    req.end()
  })
}
async function start(): Promise<void> {
  server = createDashboardServer(config(), {} as QMDStore)
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
}
describe('dashboard boundary', () => {
  it.each([
    '0.0.0.0',
    '::',
    '192.168.1.2',
  ])('refuses unauthenticated non-loopback binding %s', (host) => {
    expect(() => createDashboardServer(config(host), {} as QMDStore)).toThrow(/loopback/)
  })
  it('protects both API and static routes from unexpected Hosts', async () => {
    await start()
    expect((await get('/api/profile', 'attacker.example')).status).toBe(403)
    expect((await get('/', 'attacker.example')).status).toBe(403)
    expect((await get('/api/profile')).body).toBe('private API')
  })
  it('serves the page with a cache-busting query and rejects encoded traversal', async () => {
    await start()
    const page = await get('/index.html?v=modernization')
    expect(page.status).toBe(200)
    expect(page.body).toContain('<html')
    expect((await get('/%2e%2e%2f%2e%2e%2fpackage.json')).status).toBe(403)
    expect((await get('/%')).status).toBe(400)
  })
})
