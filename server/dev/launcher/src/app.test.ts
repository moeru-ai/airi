import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vitest'

import { createApp } from './app'
import { Launcher } from './launcher'

const origin = 'http://127.0.0.1:6110'
const root = fileURLToPath(new URL('../../../../', import.meta.url))

function setup() {
  const runtime = { start: vi.fn(async () => {
    throw new Error('docker-failed')
  }), check: vi.fn(async () => true) }
  const launcher = new Launcher(runtime)
  return { launcher, app: createApp(launcher, root), runtime }
}

describe('loopback HTTP boundary', () => {
  it('lets another browser verify a completed session without changing the queue', async () => {
    const launcher = new Launcher({ start: async () => {}, check: async () => true })
    const app = createApp(launcher, root)
    const run = launcher.start()
    await vi.waitFor(() => expect(launcher.snapshot().bridgeUrl).toBeDefined())
    const headers = { 'X-Launcher-Session': launcher.snapshot().session, 'Origin': 'http://127.0.0.1:5173', 'Content-Type': 'application/json' }
    expect((await app.request(`${origin}/api/confirm`, { method: 'POST', headers, body: '{"ok":true}' })).status).toBe(200)
    await run
    expect((await app.request(`${origin}/api/profile`, { headers })).status).toBe(200)
    expect((await app.request(`${origin}/api/confirm`, { method: 'POST', headers, body: '{"ok":false,"error":"chat"}' })).status).toBe(200)
    expect(launcher.snapshot().ready).toBe(true)
  })

  it('rejects foreign hosts and origins before starting anything', async () => {
    const { app, runtime } = setup()
    expect((await app.request('http://example.com/api/status')).status).toBe(403)
    expect((await app.request(`${origin}/api/status`, { headers: { Origin: 'https://example.com' } })).status).toBe(403)
    expect(runtime.start).not.toHaveBeenCalled()
  })

  it('requires the startup origin and current session for a start', async () => {
    const { app, launcher, runtime } = setup()
    const session = launcher.snapshot().session
    expect((await app.request(`${origin}/api/start`, { method: 'POST', headers: { Origin: origin } })).status).toBe(403)
    expect((await app.request(`${origin}/api/start`, { method: 'POST', headers: { 'Origin': 'http://127.0.0.1:5173', 'X-Launcher-Session': session } })).status).toBe(403)
    expect(runtime.start).not.toHaveBeenCalled()
    expect((await app.request(`${origin}/api/start`, { method: 'POST', headers: { 'Origin': origin, 'X-Launcher-Session': session } })).status).toBe(200)
    await vi.waitFor(() => expect(launcher.snapshot().running).toBe(false))
    expect((await app.request(`${origin}/api/start`, { method: 'POST', headers: { 'Origin': origin, 'X-Launcher-Session': session } })).status).toBe(403)
  })

  it('rejects invalid and late confirmations and does not expose the profile early', async () => {
    const { app, launcher } = setup()
    const headers = { 'X-Launcher-Session': launcher.snapshot().session, 'Content-Type': 'application/json' }
    expect((await app.request(`${origin}/api/profile`, { headers })).status).toBe(409)
    expect((await app.request(`${origin}/api/confirm`, { method: 'POST', headers, body: '{' })).status).toBe(400)
    expect((await app.request(`${origin}/api/confirm`, { method: 'POST', headers, body: '{"ok":true}' })).status).toBe(409)
    expect(launcher.snapshot().ready).toBe(false)
  })

  it('serves the independent page and translations without Docker access', async () => {
    const { app, runtime } = setup()
    expect((await app.request(origin)).status).toBe(200)
    expect((await app.request(`${origin}/client.js`)).headers.get('Content-Type')).toContain('text/javascript')
    expect((await app.request(`${origin}/locales/ru`)).status).toBe(200)
    expect(runtime.start).not.toHaveBeenCalled()
  })
})
