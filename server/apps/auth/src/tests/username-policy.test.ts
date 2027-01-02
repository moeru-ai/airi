import type { AuthDatabase } from '../db'

import { addDays } from 'date-fns'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import * as schema from '@proj-airi/auth-shared'

import { createAuth } from '../auth'
import { parseAuthEnv } from '../env'
import { isUsernameAllowed, normalizeUsername } from '../plugins/username-policy'
import { createTestDatabase } from './mock-db'

describe('isUsernameAllowed', () => {
  it('accepts lower-case letters, digits, and single underscores inside', () => {
    for (const name of ['abc', 'ada_lovelace', 'a1b2', 'name2027', '123'])
      expect(isUsernameAllowed(name), name).toBe(true)
  })

  it('rejects other characters, edge underscores, and double underscores', () => {
    for (const name of ['Name', 'na-me', 'na.me', '_name', 'name_', 'na__me', 'na me', '名字'])
      expect(isUsernameAllowed(name), name).toBe(false)
  })

  it('rejects reserved words, alone or as one part between underscores', () => {
    for (const name of ['admin', 'airi', 'official', 'airi_official', 'team_moeru', 'me', 'search'])
      expect(isUsernameAllowed(name), name).toBe(false)
  })

  it('accepts a reserved word inside a longer part', () => {
    expect(isUsernameAllowed('fairies')).toBe(true)
    expect(isUsernameAllowed('adminton')).toBe(true)
  })

  it('normalizes case and outer spaces', () => {
    expect(normalizeUsername('  Ada_Lovelace ')).toBe('ada_lovelace')
  })
})

describe('username routes', () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>
  let auth: ReturnType<typeof createAuth>
  let now = new Date('2027-01-02T00:00:00Z')

  beforeAll(async () => {
    db = await createTestDatabase()
    const env = parseAuthEnv({
      DATABASE_URL: 'postgres://localhost/test',
      REDIS_URL: 'redis://localhost:6379',
      PUBLIC_URL: 'https://api.example.com',
      BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret',
      INTERNAL_AUTH_PUBLIC_JWKS: JSON.stringify({
        keys: [{
          kty: 'OKP',
          crv: 'Ed25519',
          x: 'md5rIwg--IbJSmcfFHfajWP-ZVnjQGFTbpduK8-kTQM',
          kid: 'test-api-1',
          use: 'sig',
          alg: 'EdDSA',
        }],
      }),
      AUTH_GOOGLE_CLIENT_ID: 'google-client',
      AUTH_GOOGLE_CLIENT_SECRET: 'google-secret',
      AUTH_GITHUB_CLIENT_ID: 'github-client',
      AUTH_GITHUB_CLIENT_SECRET: 'github-secret',
    })
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(now)
    auth = createAuth(db as unknown as AuthDatabase, env)
  })

  beforeEach(async () => {
    now = new Date('2027-01-02T00:00:00Z')
    vi.setSystemTime(now)
    await db.delete(schema.userUsernameHistory)
    await db.delete(schema.session)
    await db.delete(schema.user)
    for (const id of ['user-1', 'user-2']) {
      await db.insert(schema.user).values({ id, name: id, email: `${id}@example.com`, emailVerified: true })
      await db.insert(schema.session).values({ id: `sess-${id}`, token: `token-${id}`, userId: id, expiresAt: addDays(now, 365) })
    }
  })

  afterAll(async () => {
    vi.useRealTimers()
    await db.$client.close()
  })

  function post(path: string, userId: string | null, body: unknown) {
    return auth.handler(new Request(`https://api.example.com/api/auth${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'origin': 'https://api.example.com',
        ...(userId ? { authorization: `Bearer token-${userId}` } : {}),
      },
      body: JSON.stringify(body),
    }))
  }

  async function usernameOf(userId: string) {
    const [row] = await db.select({ username: schema.user.username }).from(schema.user).where(eq(schema.user.id, userId))
    return row?.username ?? null
  }

  async function errorCode(response: Response) {
    const body = await response.json() as { code?: string }
    return body.code
  }

  it('stores a first handle in lower case', async () => {
    const response = await post('/update-user', 'user-1', { username: 'Ada_Lovelace' })
    expect(response.status).toBe(200)
    expect(await usernameOf('user-1')).toBe('ada_lovelace')
  })

  it('rejects a handle that another user has, in any case', async () => {
    await post('/update-user', 'user-1', { username: 'ada' })
    const response = await post('/update-user', 'user-2', { username: 'ADA' })
    expect(response.status).toBe(400)
    expect(await errorCode(response)).toBe('USERNAME_IS_ALREADY_TAKEN')
    expect(await usernameOf('user-2')).toBeNull()
  })

  it('rejects a reserved handle', async () => {
    const response = await post('/update-user', 'user-1', { username: 'airi_official' })
    expect(response.status).toBe(400)
    expect(await errorCode(response)).toBe('INVALID_USERNAME')
  })

  it('rejects removing the handle', async () => {
    await post('/update-user', 'user-1', { username: 'ada' })
    const response = await post('/update-user', 'user-1', { username: null })
    expect(response.status).toBe(400)
    expect(await usernameOf('user-1')).toBe('ada')
  })

  it('allows one change per interval and keeps the old handle for its user', async () => {
    await post('/update-user', 'user-1', { username: 'ada' })

    vi.setSystemTime(addDays(now, 1))
    const tooSoon = await post('/update-user', 'user-1', { username: 'ada_two' })
    expect(tooSoon.status).toBe(400)
    expect(await errorCode(tooSoon)).toBe('USERNAME_CHANGE_TOO_SOON')

    vi.setSystemTime(addDays(now, 31))
    const changed = await post('/update-user', 'user-1', { username: 'ada_two' })
    expect(changed.status).toBe(200)
    expect(await usernameOf('user-1')).toBe('ada_two')

    const [history] = await db.select().from(schema.userUsernameHistory)
    expect(history).toMatchObject({ username: 'ada', userId: 'user-1' })

    // Another user cannot take the old handle while it is held.
    const taken = await post('/update-user', 'user-2', { username: 'ada' })
    expect(taken.status).toBe(400)
    expect(await errorCode(taken)).toBe('USERNAME_IS_ALREADY_TAKEN')

    const available = await post('/is-username-available', 'user-2', { username: 'ada' })
    expect(await available.json()).toEqual({ available: false })

    // After the hold, the old handle is free again.
    vi.setSystemTime(addDays(now, 31 + 91))
    const freed = await post('/update-user', 'user-2', { username: 'ada' })
    expect(freed.status).toBe(200)
    expect(await usernameOf('user-2')).toBe('ada')
  })

  it('keeps a held handle from a new account on sign-up', async () => {
    await post('/update-user', 'user-1', { username: 'ada' })
    vi.setSystemTime(addDays(now, 31))
    await post('/update-user', 'user-1', { username: 'ada_two' })

    const response = await post('/sign-up/email', null, {
      name: 'New',
      email: 'new@example.com',
      password: 'a-long-test-password',
      username: 'ada',
    })
    expect(response.status).toBe(400)
    expect(await errorCode(response)).toBe('USERNAME_IS_ALREADY_TAKEN')
    const rows = await db.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.email, 'new@example.com'))
    expect(rows).toEqual([])
  })

  it('lets a user take back their own held handle', async () => {
    await post('/update-user', 'user-1', { username: 'ada' })
    vi.setSystemTime(addDays(now, 31))
    await post('/update-user', 'user-1', { username: 'ada_two' })

    const available = await post('/is-username-available', 'user-1', { username: 'ada' })
    expect(await available.json()).toEqual({ available: true })

    vi.setSystemTime(addDays(now, 45))
    // The interval still applies to the change back.
    const tooSoon = await post('/update-user', 'user-1', { username: 'ada' })
    expect(await errorCode(tooSoon)).toBe('USERNAME_CHANGE_TOO_SOON')

    vi.setSystemTime(addDays(now, 62))
    const back = await post('/update-user', 'user-1', { username: 'ada' })
    expect(back.status).toBe(200)
    const rows = await db.select({ username: schema.userUsernameHistory.username }).from(schema.userUsernameHistory)
    expect(rows.map(row => row.username)).toEqual(['ada_two'])
  })

  it('does not offer sign-in with the handle', async () => {
    await post('/update-user', 'user-1', { username: 'ada' })
    const response = await post('/sign-in/username', null, { username: 'ada', password: 'secret-password' })
    expect(response.status).toBe(404)
  })
})
