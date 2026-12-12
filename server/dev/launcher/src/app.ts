import type { Launcher } from './launcher'

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { useLogg } from '@guiiai/logg'
import { ApiError, createErrorHandler, ok } from '@proj-airi/backend-shared/http'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { safeParse } from 'valibot'

import { bridgeResultSchema } from './contracts'
import { profile } from './runtime'

/** Serves the local controller. Only the two fixed loopback browser origins can read or mutate its state. */
export function createApp(launcher: Launcher, root: string) {
  const app = new Hono()
  const launcherOrigin = 'http://127.0.0.1:6110'
  const webOrigin = 'http://127.0.0.1:5173'

  app.onError(createErrorHandler(useLogg('local-launcher')))
  app.use('*', async (c, next) => {
    if (new URL(c.req.url).host !== '127.0.0.1:6110')
      throw new ApiError(403, 'HOST_REJECTED', 'Open the loopback launcher address.')
    const origin = c.req.header('Origin')
    if (origin && origin !== launcherOrigin && origin !== webOrigin)
      throw new ApiError(403, 'ORIGIN_REJECTED', 'This origin cannot use the launcher.')
    c.header('Cache-Control', 'no-store')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('Content-Security-Policy', 'default-src \'self\'; script-src \'self\'; style-src \'self\'; frame-src http://127.0.0.1:5173; connect-src \'self\'; frame-ancestors \'none\'')
    await next()
  })
  app.use('/api/*', cors({ origin: [launcherOrigin, webOrigin], allowHeaders: ['Content-Type', 'X-Launcher-Session'], allowMethods: ['GET', 'POST', 'OPTIONS'] }))
  app.use('/api/*', async (c, next) => {
    if (c.req.method === 'OPTIONS')
      return next()
    if (c.req.path === '/api/status' && c.req.method === 'GET') {
      if (c.req.header('Origin') === webOrigin)
        throw new ApiError(403, 'STATUS_REJECTED', 'The startup page owns this resource.')
      return next()
    }
    if (c.req.header('X-Launcher-Session') !== launcher.snapshot().session)
      throw new ApiError(403, 'SESSION_REJECTED', 'Reload the startup page.')
    await next()
  })
  app.get('/api/status', c => ok(c, launcher.snapshot()))
  app.post('/api/start', (c) => {
    if (c.req.header('Origin') !== launcherOrigin)
      throw new ApiError(403, 'START_REJECTED', 'Start from the startup page.')
    void launcher.start()
    return ok(c, launcher.snapshot())
  })
  app.get('/api/profile', (c) => {
    if (!launcher.snapshot().bridgeUrl && !launcher.snapshot().ready)
      throw new ApiError(409, 'PROFILE_NOT_PENDING', 'The browser step is not pending.')
    return ok(c, profile)
  })
  app.post('/api/confirm', async (c) => {
    const result = safeParse(bridgeResultSchema, await c.req.json().catch(() => undefined))
    if (!result.success)
      throw new ApiError(400, 'INVALID_CONFIRMATION', 'Invalid browser confirmation.')
    if (!launcher.snapshot().ready && !launcher.confirmBrowser(result.output))
      throw new ApiError(409, 'CONFIRMATION_NOT_PENDING', 'The browser step is not pending.')
    return ok(c, { accepted: true })
  })
  app.get('/locales/:locale', async (c) => {
    const locale = c.req.param('locale') === 'en' ? 'en' : 'ru'
    const contents = await readFile(resolve(root, `packages/i18n/src/local-launcher/${locale}.json`), 'utf8')
    c.header('Content-Type', 'application/json')
    return c.body(contents)
  })
  for (const [route, file, type] of [
    ['/', 'index.html', 'text/html; charset=utf-8'],
    ['/client.js', 'client.js', 'text/javascript; charset=utf-8'],
    ['/style.css', 'style.css', 'text/css; charset=utf-8'],
  ]) {
    app.get(route, async (c) => {
      c.header('Content-Type', type)
      return c.body(await readFile(resolve(root, 'server/dev/launcher/public', file), 'utf8'))
    })
  }
  return app
}
