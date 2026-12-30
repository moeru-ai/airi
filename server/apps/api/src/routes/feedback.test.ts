import type { Database } from '../libs/db'
import type { ObjectStore } from '../services/adapters/object-store'
import type { HonoEnv } from '../types/hono'

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

import { PGlite } from '@electric-sql/pglite'
import { useLogger } from '@guiiai/logg'
import { createErrorHandler } from '@proj-airi/backend-shared/http'
import { drizzle } from 'drizzle-orm/pglite'
import { Hono } from 'hono'
import { expect, it } from 'vitest'

import { createFeedbackService, feedbackScreenshotPurpose } from '../services/domain/feedback'
import { createUploadSessionService } from '../services/domain/upload-sessions'
import { createFeedbackRoutes } from './feedback'

it('stores a report once per owner, rejects invalid requests and removes reports with the account', async () => {
  const client = new PGlite()
  try {
    await client.exec(`CREATE TABLE "user" (id text primary key); INSERT INTO "user" VALUES ('one'), ('two'), ('three');`)
    await client.exec(await readFile(new URL('../../drizzle/0045_app_feedback.sql', import.meta.url), 'utf8'))
    const migration = await readFile(new URL('../../drizzle/0033_display_models.sql', import.meta.url), 'utf8')
    await client.exec(migration.slice(migration.indexOf('CREATE TABLE "upload_sessions"')))
    const bytes = Buffer.from([0xFF, 0xD8, 0xFF, 0xD9])
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    let signature = bytes
    const removed: string[] = []
    let failingKey = ''
    const store = {
      async createUploadTarget() { return { url: 'https://store.test/upload', headers: {} } },
      async inspectObject() { return { ContentLength: bytes.length, ChecksumSHA256: Buffer.from(sha256, 'hex').toString('base64') } },
      async getObject() { return { Body: { transformToByteArray: async () => signature } } },
      async deleteObject(key: string) {
        if (key === failingKey)
          throw new Error('Storage unavailable')
        removed.push(key)
      },
    }
    // Use the same SQL executor surface with PGlite and a deterministic object store.
    const db = drizzle(client)
    const database = db as typeof db & Database
    const storage = store as typeof store & ObjectStore
    const service = createFeedbackService(database, storage)
    const cleanup = createUploadSessionService(storage)
    let owner = ''
    const app = new Hono<HonoEnv>()
      .onError(createErrorHandler(useLogger('feedback-test')))
      .use('*', async (c, next) => {
        c.set('user', owner
          ? {
              id: owner,
              name: owner,
              email: 'test@example.com',
              emailVerified: true,
              image: null,
              banned: false,
              banReason: null,
              banExpires: null,
              lastSeenAt: null,
              createdAt: new Date(0),
              updatedAt: new Date(0),
            }
          : null)
        await next()
      })
      .route('/api/v1/feedback', createFeedbackRoutes(service))
    const requestId = '092f034e-9519-40d4-848d-724df051bada'
    const report = { requestId, appVersion: '1.0', message: '  Keyboard  ' }
    const submit = (body = report) => app.request('/api/v1/feedback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    expect((await submit()).status).toBe(401)
    owner = 'one'
    expect((await submit({ ...report, message: '  ' })).status).toBe(400)
    expect((await submit({ ...report, message: 'a'.repeat(2001) })).status).toBe(400)
    const response = await submit()
    expect(response.status).toBe(201)
    expect(await response.json()).toEqual({ requestId })
    expect((await submit()).status).toBe(200)
    expect((await submit({ ...report, message: 'changed' })).status).toBe(409)
    expect((await submit()).status).toBe(429)
    owner = 'two'
    expect((await app.request('/api/v1/feedback', { method: 'POST', body: JSON.stringify(report) })).status).toBe(400)
    expect((await submit()).status).toBe(201)
    const forged = { ...report, ownerId: 'one' }
    expect((await submit(forged)).status).toBe(400)
    const forgedReview = { ...report, status: 'resolved', internalNote: 'private' }
    expect((await submit(forgedReview)).status).toBe(400)
    owner = 'three'
    const shotId = '192f034e-9519-40d4-848d-724df051bada'
    const reserve = (id: string, size = bytes.length) => app.request('/api/v1/feedback/screenshots', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: id, size, sha256 }),
    })
    expect((await reserve(shotId, 2097153)).status).toBe(400)
    const first = await reserve(shotId)
    expect(first.status).toBe(201)
    const target = await first.json() as { uploadId: string }
    const retry = await reserve(shotId)
    expect(retry.status).toBe(200)
    expect(await retry.json()).toMatchObject({ uploadId: target.uploadId })
    expect(target.uploadId).toBeTruthy()
    const withImage = { ...report, requestId: shotId, screenshotUploadId: target.uploadId }
    owner = 'two'
    expect((await submit(withImage)).status).toBe(409)
    owner = 'three'
    expect((await submit({ ...withImage, requestId })).status).toBe(409)
    expect((await submit(withImage)).status).toBe(201)
    const completed = await reserve(shotId)
    expect(completed.status).toBe(200)
    expect(await completed.json()).toEqual({ uploadId: target.uploadId, upload: null })
    expect((await submit(withImage)).status).toBe(200)
    expect((await client.query('SELECT screenshot_size FROM app_feedback WHERE screenshot_key IS NOT NULL')).rows).toEqual([{ screenshot_size: bytes.length }])
    const expiredId = shotId.replace('192f', '392f')
    const { reservation: expired } = await service.reserve(owner, { requestId: expiredId, size: bytes.length, sha256 })
    await client.query('UPDATE upload_sessions SET expires_at = now() - interval \'1 day\' WHERE id = $1', [expired.uploadId])
    const { reservation: renewed } = await service.reserve(owner, { requestId: expiredId, size: bytes.length, sha256 })
    expect(renewed.uploadId).not.toBe(expired.uploadId)
    expect(removed).toContain(`feedback/${expired.uploadId}.jpg`)
    expect(removed).not.toContain(`feedback/${target.uploadId}.jpg`)
    const invalidId = shotId.replace('192f', '292f')
    const { reservation: invalid } = await service.reserve(owner, { requestId: invalidId, size: bytes.length, sha256 })
    signature = Buffer.from('bad')
    await expect(service.submit(owner, { ...report, requestId: invalidId, screenshotUploadId: invalid.uploadId })).rejects.toThrow()
    expect(removed).toContain(`feedback/${invalid.uploadId}.jpg`)
    await service.deleteAllForUser(owner)
    await service.deleteAllForUser(owner)
    await client.exec(`DELETE FROM "user" WHERE id = 'three'`)
    const completedKey = `feedback/${target.uploadId}.jpg`
    const lateKey = `feedback/${renewed.uploadId}.jpg`
    await cleanup.reclaimExpired(database, feedbackScreenshotPurpose)
    expect(removed).not.toContain(completedKey)
    expect(removed).not.toContain(lateKey)
    expect((await client.query('SELECT status FROM upload_sessions')).rows).toEqual(Array.from({ length: 3 }, () => ({ status: 'aborted' })))

    signature = bytes
    const other = await service.reserve('one', { requestId: shotId, size: bytes.length, sha256 })
    await service.submit('one', { ...withImage, screenshotUploadId: other.reservation.uploadId })
    const otherKey = `feedback/${other.reservation.uploadId}.jpg`

    // A delayed PUT may land after account deletion. Retain its key across a failed sweep.
    await client.exec(`UPDATE upload_sessions SET expires_at = now() - interval '1 day'`)
    failingKey = lateKey
    await expect(cleanup.reclaimExpired(database, feedbackScreenshotPurpose)).rejects.toThrow()
    expect(removed).toContain(completedKey)
    expect((await client.query('SELECT object_key FROM upload_sessions WHERE status = \'aborted\'')).rows).toEqual([{ object_key: lateKey }])
    failingKey = ''
    await cleanup.reclaimExpired(database, feedbackScreenshotPurpose)
    expect(removed).toContain(lateKey)
    expect(removed).not.toContain(otherKey)
    expect((await client.query('SELECT object_key FROM upload_sessions')).rows).toEqual([{ object_key: otherKey }])
    await client.exec(`DELETE FROM "user" WHERE id = 'two'`)
    expect((await client.query('SELECT owner_id, message FROM app_feedback WHERE request_id = $1', [requestId])).rows).toEqual([{ owner_id: 'one', message: 'Keyboard' }])
  }
  finally {
    await client.close()
  }
}, 20000)
