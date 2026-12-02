import type { InternalRequestSigner } from '@proj-airi/backend-shared/internal-auth'
import type { MiddlewareHandler } from 'hono'

import type { Database } from '../libs/db'
import type { Env } from '../libs/env'
import type { HonoEnv } from '../types/hono'

import { createUnauthorizedError } from '@proj-airi/backend-shared/http'

import { resolveRequestAuth } from '../libs/request-auth'

/**
 * Session middleware injects the user and session into the Hono context.
 * It does not block unauthorized requests.
 */
export function sessionMiddleware(
  db: Database,
  env: Env,
  internalRequestSigner?: InternalRequestSigner,
): MiddlewareHandler<HonoEnv> {
  return async (c, next) => {
    const session = await resolveRequestAuth(db, env, c.req.raw.headers, {
      method: c.req.method,
      internalRequestSigner,
      onSetCookie(setCookies) {
        for (const cookie of setCookies)
          c.header('Set-Cookie', cookie, { append: true })
      },
    })

    if (!session) {
      c.set('user', null)
      c.set('session', null)
      return await next()
    }

    c.set('user', session.user)
    c.set('session', session.session)
    await next()
  }
}

/**
 * Auth guard middleware blocks requests if the user is not authenticated.
 * Must be used after sessionMiddleware.
 */
export const authGuard: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const user = c.get('user')
  if (!user) {
    throw createUnauthorizedError()
  }
  await next()
}
