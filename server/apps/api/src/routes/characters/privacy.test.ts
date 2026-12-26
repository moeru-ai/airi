import type { Database } from '../../libs/db'
import type { HonoEnv } from '../../types/hono'

import { ApiError } from '@proj-airi/backend-shared/http'
import { Hono } from 'hono'
import { beforeAll, describe, expect, it } from 'vitest'

import { createCharacterRoutes } from '.'
import { mockDB } from '../../libs/mock-db'
import { createCharacterService } from '../../services/domain/characters'

import * as schema from '../../schemas'

// ROOT CAUSE: Public character reads returned the owner's complete provider config.
// Discovery keeps the configuration shape with empty provider fields.
describe('character credential isolation', () => {
  let db: Database
  let app: Hono<HonoEnv>
  const owner = { id: 'privacy-owner', name: 'Owner', email: 'owner@privacy.test' }
  const reader = { id: 'privacy-reader', name: 'Reader', email: 'reader@privacy.test' }
  const secret = 'synthetic-character-provider-secret'

  beforeAll(async () => {
    db = await mockDB(schema)
    await db.insert(schema.user).values([owner, reader])
    const service = createCharacterService(db)
    await service.create({
      character: { id: 'private-config', version: '1', coverUrl: 'cover', characterId: 'character', ownerId: owner.id, creatorId: owner.id },
      capabilities: [{ type: 'llm', config: { apiKey: secret, apiBaseUrl: `https://provider.test/${secret}`, llm: { model: 'test', temperature: 1 } } }],
      i18n: [{ language: 'en', name: 'Public character', description: 'Shared metadata', tags: [] }],
    })
    app = new Hono<HonoEnv>()
    app.onError((error, c) => error instanceof ApiError ? c.json({ error: error.errorCode }, error.statusCode) : c.json({ error: error.message }, 500))
    app.use('*', async (c, next) => {
      const id = c.req.header('x-test-account')
      if (id) {
        const user = await db.query.user.findFirst({ where: (users, { eq }) => eq(users.id, id) })
        if (user)
          c.set('user', user)
      }
      await next()
    })
    app.route('/', createCharacterRoutes(service))
  })

  it.each(['/?all=true', '/private-config'])('keeps a client-readable public projection at %s', async (path) => {
    const response = await app.request(path, { headers: { 'x-test-account': reader.id } })
    expect(response.status).toBe(200)
    const body = await response.json()
    const character = Array.isArray(body) ? body[0] : body
    expect(character.i18n).toMatchObject([{ name: 'Public character' }])
    expect(character.capabilities).toMatchObject([{ id: expect.any(String), type: 'llm' }])
    expect(character.capabilities[0].config).toEqual({ apiKey: '', apiBaseUrl: '' })
    expect(JSON.stringify(body)).not.toContain(secret)
  })

  it.each(['/', '/?all=true', '/private-config'])('preserves owner configuration at %s', async (path) => {
    const response = await app.request(path, { headers: { 'x-test-account': owner.id } })
    expect(response.status).toBe(200)
    expect(await response.text()).toContain(secret)
  })

  it('keeps the owner list scoped to the signed-in account', async () => {
    const response = await app.request('/', { headers: { 'x-test-account': reader.id } })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual([])
  })

  it('rejects anonymous reads', async () => {
    expect((await app.request('/?all=true')).status).toBe(401)
    expect((await app.request('/private-config')).status).toBe(401)
  })
})
