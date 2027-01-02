import type { Database } from '../../libs/db'
import type { ObjectStore } from '../adapters/object-store'

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

import { addMinutes, subMilliseconds } from 'date-fns'
import { eq } from 'drizzle-orm'
import { safeParse } from 'valibot'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { mockDB } from '../../libs/mock-db'
import { createChatService } from './chats'
import { createDisplayModelService, ReserveDisplayModelUploadSchema } from './display-models'
import { createSyncFeedService } from './sync-feed'
import { createUploadSessionService } from './upload-sessions'

import * as schema from '../../schemas'

function sha256(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}

function createFakeStore() {
  const objects = new Map<string, Buffer>()
  const targets: Array<{ Key?: string, ChecksumSHA256?: string, ContentLength?: number }> = []
  const store = {
    objects,
    targets,
    async createUploadTarget(input: { Key?: string, ChecksumSHA256?: string, ContentLength?: number }) {
      targets.push(input)
      return { url: `https://store.test/${input.Key}`, headers: { 'x-amz-checksum-sha256': input.ChecksumSHA256 ?? '', 'if-none-match': '*' } }
    },
    async createDownloadUrl(key: string) {
      return `https://store.test/${key}?download`
    },
    async inspectObject(key: string) {
      const body = objects.get(key)
      if (!body)
        throw Object.assign(new Error('missing'), { $metadata: { httpStatusCode: 404 } })
      return { ContentLength: body.length, ChecksumSHA256: createHash('sha256').update(body).digest('base64'), $metadata: {} }
    },
    async getObject(key: string, range?: string) {
      const end = Number(range?.split('-')[1] ?? Infinity)
      const body = objects.get(key)!.subarray(0, end + 1)
      return { Body: { transformToByteArray: async () => new Uint8Array(body) } }
    },
    async deleteObject(key: string) {
      objects.delete(key)
    },
  }
  return store as typeof store & ObjectStore
}

const zipBytes = Buffer.concat([Buffer.from([0x50, 0x4B, 0x03, 0x04]), Buffer.from('model')])

function reserveInput(bytes = zipBytes, overrides = {}) {
  return { id: 'display-model-a', requestId: 'req-1', format: 'live2d-zip' as const, name: 'Hiyori', originalFilename: 'hiyori.zip', byteSize: bytes.length, sha256: sha256(bytes), ...overrides }
}

describe('displayModelService', () => {
  let db: Database
  let store: ReturnType<typeof createFakeStore>

  function createService(limits?: { maxFileBytes: number, quotaBytes: number }) {
    return createDisplayModelService(db, store, createUploadSessionService(store), limits)
  }

  async function upload(service: ReturnType<typeof createService>, owner: string, bytes = zipBytes, overrides = {}) {
    const { upload: target } = await service.reserveUpload(owner, reserveInput(bytes, overrides))
    store.objects.set(new URL(target!.url).pathname.slice(1), bytes)
    return service.completeUpload(owner, target!.uploadId)
  }

  beforeEach(async () => {
    db = await mockDB(schema)
    store = createFakeStore()
  })

  it('publishes a model only after its bytes verify', async () => {
    const service = createService()
    const { upload: target } = await service.reserveUpload('owner', reserveInput())

    expect(target!.url).toContain('display-models/owner/display-model-a/')
    expect(await service.list('owner')).toEqual([])
    await expect(service.completeUpload('owner', target!.uploadId)).rejects.toMatchObject({ statusCode: 409 })

    store.objects.set(new URL(target!.url).pathname.slice(1), zipBytes)
    const model = await service.completeUpload('owner', target!.uploadId)

    expect(model).toMatchObject({ id: 'display-model-a', revision: 1, byteSize: zipBytes.length })
    expect(await service.list('owner')).toHaveLength(1)
    expect(await service.completeUpload('owner', target!.uploadId)).toEqual(model)
  })

  // ROOT CAUSE: Upload-session targets omitted the byte size sent to the signer.
  it('codex Security passes the reserved byte length to storage admission', async () => {
    const service = createService()
    await service.reserveUpload('owner', reserveInput())
    expect(store.targets).toHaveLength(1)
    expect(store.targets[0].ContentLength).toBe(zipBytes.length)
  })

  it('rejects and removes bytes that do not match the reservation', async () => {
    const service = createService()
    const { upload: target } = await service.reserveUpload('owner', reserveInput())
    const key = new URL(target!.url).pathname.slice(1)
    store.objects.set(key, Buffer.from('wrong bytes!'.padEnd(zipBytes.length, '.')))

    await expect(service.completeUpload('owner', target!.uploadId)).rejects.toMatchObject({ statusCode: 422 })
    expect(store.objects.has(key)).toBe(false)
    expect(await service.list('owner')).toEqual([])
  })

  it('rejects a file whose signature does not match its format', async () => {
    const service = createService()
    const bytes = Buffer.from('not a zip file')
    const { upload: target } = await service.reserveUpload('owner', reserveInput(bytes))
    store.objects.set(new URL(target!.url).pathname.slice(1), bytes)

    await expect(service.completeUpload('owner', target!.uploadId)).rejects.toMatchObject({ statusCode: 422 })
  })

  it('returns the same session for a replayed request id and rejects a changed one', async () => {
    const service = createService()
    const first = await service.reserveUpload('owner', reserveInput())
    const replay = await service.reserveUpload('owner', reserveInput())

    expect(replay.upload!.uploadId).toBe(first.upload!.uploadId)
    await expect(service.reserveUpload('owner', reserveInput(zipBytes, { sha256: 'a'.repeat(64) }))).rejects.toMatchObject({ statusCode: 409 })
  })

  // The client reserves a new session for each attempt, so an old session cannot block a later attempt.
  it('publishes a model with a new request id after an earlier session expired', async () => {
    const service = createService()
    const expired = await service.reserveUpload('owner', reserveInput())
    store.objects.set(new URL(expired.upload!.url).pathname.slice(1), zipBytes)
    const inspectObject = store.inspectObject
    vi.spyOn(store, 'inspectObject').mockImplementationOnce(async (key) => {
      const object = await inspectObject(key)
      await db.update(schema.uploadSessions).set({ expiresAt: new Date(0) }).where(eq(schema.uploadSessions.id, expired.upload!.uploadId))
      return object
    })
    await expect(service.completeUpload('owner', expired.upload!.uploadId)).rejects.toMatchObject({ statusCode: 410 })

    await expect(upload(service, 'owner', zipBytes, { requestId: 'req-2' })).resolves.toMatchObject({ id: 'display-model-a' })
  })

  it('publishes a model with a new request id after verification aborted an earlier session', async () => {
    const service = createService()
    const aborted = await service.reserveUpload('owner', reserveInput())
    store.objects.set(new URL(aborted.upload!.url).pathname.slice(1), Buffer.concat([zipBytes, Buffer.from('x')]))
    await expect(service.completeUpload('owner', aborted.upload!.uploadId)).rejects.toMatchObject({ statusCode: 422 })

    await expect(upload(service, 'owner', zipBytes, { requestId: 'req-2' })).resolves.toMatchObject({ id: 'display-model-a' })
  })

  it('skips the upload for a ready model with the same bytes and rejects different bytes', async () => {
    const service = createService()
    await upload(service, 'owner')

    expect((await service.reserveUpload('owner', reserveInput(zipBytes, { requestId: 'req-2' }))).upload).toBeNull()
    const other = Buffer.concat([zipBytes, Buffer.from('x')])
    await expect(service.reserveUpload('owner', reserveInput(other, { requestId: 'req-3' }))).rejects.toMatchObject({ statusCode: 409 })
  })

  it('publishes a new id for stored bytes without an upload and counts the bytes once', async () => {
    const service = createService({ maxFileBytes: zipBytes.length, quotaBytes: zipBytes.length * 2 })
    await upload(service, 'owner')
    const pushed: string[] = []
    service.onSyncPush(push => pushed.push(...(push.event.changes.displayModels ?? []).map(model => model.id)))

    const copy = await service.reserveUpload('owner', reserveInput(zipBytes, { id: 'display-model-b', requestId: 'req-2', name: 'Copy' }))
    expect(copy.upload).toBeNull()
    // Other devices hear of the new model at once, as after a normal upload.
    expect(pushed).toEqual(['display-model-b'])
    expect(await service.list('owner')).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'display-model-b', name: 'Copy', revision: 1 }),
    ]))
    const first = await service.createDownload('owner', 'display-model-a')
    expect((await service.createDownload('owner', 'display-model-b')).url).toBe(first.url)

    // Two ids use one stored copy, so one more file still fits in the quota.
    const other = Buffer.concat([zipBytes.subarray(0, -1), Buffer.from('X')])
    await expect(service.reserveUpload('owner', reserveInput(other, { id: 'display-model-c', requestId: 'req-3' }))).resolves.toMatchObject({ upload: expect.anything() })

    // The deletion marker of one id leaves the other id usable.
    const [model] = (await service.list('owner')).filter(row => row.id === 'display-model-a')
    await service.remove('owner', 'display-model-a', model.revision)
    expect((await service.createDownload('owner', 'display-model-b')).url).toBe(first.url)
  })

  it('publishes a pending id when another id of the account stores its bytes', async () => {
    const service = createService()
    await service.reserveUpload('owner', reserveInput(zipBytes, { id: 'display-model-b', requestId: 'req-pending' }))
    await upload(service, 'owner')

    expect((await service.reserveUpload('owner', reserveInput(zipBytes, { id: 'display-model-b', requestId: 'req-2' }))).upload).toBeNull()
    expect(await service.createDownload('owner', 'display-model-b')).toMatchObject({ sha256: sha256(zipBytes) })
  })

  it('does not reuse bytes from a deleted model or another account', async () => {
    const service = createService()
    const model = await upload(service, 'owner')

    expect((await service.reserveUpload('other-owner', reserveInput())).upload).not.toBeNull()

    await service.remove('owner', model.id, model.revision)
    expect((await service.reserveUpload('owner', reserveInput(zipBytes, { id: 'display-model-b', requestId: 'req-2' }))).upload).not.toBeNull()
  })

  it('enforces file size and account quota, counting pending reservations', async () => {
    const service = createService({ maxFileBytes: zipBytes.length, quotaBytes: zipBytes.length * 2 })

    await expect(service.reserveUpload('owner', reserveInput(Buffer.concat([zipBytes, zipBytes])))).rejects.toMatchObject({ statusCode: 413 })
    await service.reserveUpload('owner', reserveInput())
    await service.reserveUpload('owner', reserveInput(zipBytes, { id: 'display-model-b', requestId: 'req-2' }))
    await expect(service.reserveUpload('owner', reserveInput(zipBytes, { id: 'display-model-c', requestId: 'req-3' }))).rejects.toMatchObject({ statusCode: 402 })
  })

  // ROOT CAUSE: Reservations for the same model were excluded from quota and
  // expired request IDs received fresh signed URLs without a new reservation.
  it('codex Security charges every same-model target while preserving fresh-request retries', async () => {
    const service = createService({ maxFileBytes: zipBytes.length, quotaBytes: zipBytes.length * 2 })
    const first = await service.reserveUpload('owner', reserveInput())
    const retry = await service.reserveUpload('owner', reserveInput(zipBytes, { requestId: 'another-request' }))
    expect(retry.upload!.uploadId).not.toBe(first.upload!.uploadId)
    await expect(service.reserveUpload('owner', reserveInput(zipBytes, { requestId: 'third-request' }))).rejects.toMatchObject({ statusCode: 429 })
    const sessions = await db.select().from(schema.uploadSessions)
    expect(sessions).toHaveLength(2)
    expect((await service.reserveUpload('owner', reserveInput())).upload!.uploadId).toBe(first.upload!.uploadId)
  })

  it('lets a legacy client retry at quota after its earlier target expires', async () => {
    const service = createService({ maxFileBytes: zipBytes.length, quotaBytes: zipBytes.length })
    const { upload: first } = await service.reserveUpload('owner', reserveInput())
    await expect(service.reserveUpload('owner', reserveInput(zipBytes, { requestId: 'retry' }))).rejects.toMatchObject({
      statusCode: 429,
    })
    expect(store.targets).toHaveLength(1)
    await db.update(schema.uploadSessions).set({ expiresAt: new Date(0) }).where(eq(schema.uploadSessions.id, first!.uploadId))
    await expect(upload(service, 'owner', zipBytes, { requestId: 'next-retry' })).resolves.toMatchObject({ id: 'display-model-a' })
  })

  it('returns 402 if the file still exceeds quota without earlier targets for this model', async () => {
    const larger = Buffer.concat([zipBytes, Buffer.from('x')])
    const service = createService({ maxFileBytes: larger.length, quotaBytes: zipBytes.length * 2 })
    // Other bytes of the same size. Equal bytes would publish the model at once and leave no pending upload to test.
    const other = Buffer.from(zipBytes)
    other[other.length - 1] ^= 0xFF
    await upload(service, 'owner', other, { id: 'display-model-b', requestId: 'other-model' })
    await service.reserveUpload('owner', reserveInput())

    await expect(service.reserveUpload('owner', reserveInput(larger, { requestId: 'larger' }))).rejects.toMatchObject({
      statusCode: 402,
      errorCode: 'PAYMENT_REQUIRED',
      details: { code: 'DISPLAY_MODEL_QUOTA_EXCEEDED' },
    })
    expect(store.targets).toHaveLength(2)
    expect(await db.select().from(schema.uploadSessions)).toHaveLength(2)
  })

  it('refuses to re-sign expired and aborted requests', async () => {
    const service = createService()
    const { upload } = await service.reserveUpload('owner', reserveInput())
    await db.update(schema.uploadSessions).set({ expiresAt: subMilliseconds(new Date(), 1) }).where(eq(schema.uploadSessions.id, upload!.uploadId))
    await expect(service.reserveUpload('owner', reserveInput())).rejects.toMatchObject({ statusCode: 410 })
    await db.update(schema.uploadSessions).set({ status: 'aborted', expiresAt: addMinutes(new Date(), 1) }).where(eq(schema.uploadSessions.id, upload!.uploadId))
    await expect(service.reserveUpload('owner', reserveInput())).rejects.toMatchObject({ statusCode: 409 })
    expect(store.targets).toHaveLength(1)
  })

  it('rejects completion when the model changes during storage verification', async () => {
    const service = createService()
    const { upload } = await service.reserveUpload('owner', reserveInput())
    store.objects.set(new URL(upload!.url).pathname.slice(1), zipBytes)
    const inspectObject = store.inspectObject
    vi.spyOn(store, 'inspectObject').mockImplementationOnce(async (key) => {
      const object = await inspectObject(key)
      await db.update(schema.displayModels).set({ sha256: 'b'.repeat(64) }).where(eq(schema.displayModels.id, 'display-model-a'))
      return object
    })
    await expect(service.completeUpload('owner', upload!.uploadId)).rejects.toMatchObject({ statusCode: 409 })
    expect(await service.list('owner')).toEqual([])
    const [session] = await db.select().from(schema.uploadSessions)
    expect(session.status).toBe('pending')
  })

  it('counts unexpired aborted targets until their signed capability expires', async () => {
    const service = createService({ maxFileBytes: zipBytes.length, quotaBytes: zipBytes.length })
    const { upload } = await service.reserveUpload('owner', reserveInput())
    await db.update(schema.uploadSessions).set({ status: 'aborted' }).where(eq(schema.uploadSessions.id, upload!.uploadId))
    await expect(service.reserveUpload('owner', reserveInput(zipBytes, { id: 'another-model', requestId: 'req-2' }))).rejects.toMatchObject({ statusCode: 402 })
    expect(await db.select().from(schema.uploadSessions)).toHaveLength(1)
  })

  it('hides models, uploads, and downloads from other accounts', async () => {
    const service = createService()
    const { upload: target } = await service.reserveUpload('owner', reserveInput())
    store.objects.set(new URL(target!.url).pathname.slice(1), zipBytes)

    await expect(service.completeUpload('intruder', target!.uploadId)).rejects.toMatchObject({ statusCode: 404 })
    await service.completeUpload('owner', target!.uploadId)
    await expect(service.createDownload('intruder', 'display-model-a')).rejects.toMatchObject({ statusCode: 404 })
    expect(await service.list('intruder')).toEqual([])
    expect(await service.createDownload('owner', 'display-model-a')).toMatchObject({ sha256: sha256(zipBytes) })
  })

  it('renames and deletes with revision checks and leaves a deletion marker', async () => {
    const service = createService()
    const model = await upload(service, 'owner')

    await expect(service.rename('owner', model.id, 'Stale', model.revision + 1)).rejects.toMatchObject({ statusCode: 409 })
    const renamed = await service.rename('owner', model.id, 'Renamed', model.revision)
    expect(renamed).toMatchObject({ name: 'Renamed', revision: model.revision + 1 })

    await expect(service.remove('owner', model.id, model.revision)).rejects.toMatchObject({ statusCode: 409 })
    await service.remove('owner', model.id, renamed.revision)

    const [marker] = await service.list('owner')
    expect(marker.deletedAt).not.toBeNull()
    await expect(service.createDownload('owner', model.id)).rejects.toMatchObject({ statusCode: 404 })
    await expect(service.reserveUpload('owner', reserveInput(zipBytes, { requestId: 'req-9' }))).rejects.toMatchObject({ statusCode: 409 })
  })

  describe('preview image', () => {
    const webpBytes = Buffer.concat([Buffer.from('RIFF'), Buffer.from('preview')])
    const previewInput = (bytes: Buffer, overrides = {}) => ({ requestId: 'preview-1', contentType: 'image/webp' as const, byteSize: bytes.length, sha256: sha256(bytes), ...overrides })
    const thumbnail = { hash: 'AAAAAAAAAAAAAAAAAAAAAAAA', width: 360, height: 480 }

    async function uploadPreview(service: ReturnType<typeof createService>, modelId: string, bytes = webpBytes, overrides = {}) {
      const { upload: target } = await service.reservePreview('owner', modelId, previewInput(bytes, overrides))
      store.objects.set(new URL(target!.url).pathname.slice(1), bytes)
      return service.completePreview('owner', modelId, target!.uploadId, { thumbnail })
    }

    it('stores the image in object storage and keeps only its metadata on the model', async () => {
      const service = createService()
      const model = await upload(service, 'owner')
      expect(model.preview).toBeNull()

      const updated = await uploadPreview(service, model.id)

      expect(updated).toMatchObject({ revision: model.revision + 1, preview: { sha256: sha256(webpBytes), byteSize: webpBytes.length, thumbnail } })
      expect((await service.list('owner'))[0].preview).toEqual(updated.preview)
      const download = await service.createPreviewDownload('owner', model.id)
      expect(download).toMatchObject({ sha256: sha256(webpBytes), byteSize: webpBytes.length })
      expect(store.objects.get(new URL(download.url).pathname.slice(1))).toEqual(webpBytes)
    })

    it('keeps the first preview, and reserves nothing for the same bytes again', async () => {
      const service = createService()
      const model = await upload(service, 'owner')
      await uploadPreview(service, model.id)

      expect(await service.reservePreview('owner', model.id, previewInput(webpBytes, { requestId: 'preview-2' }))).toEqual({ upload: null })
      const other = Buffer.concat([Buffer.from('RIFF'), Buffer.from('other')])
      await expect(service.reservePreview('owner', model.id, previewInput(other, { requestId: 'preview-3' }))).rejects.toMatchObject({ statusCode: 409 })
    })

    it('refuses a preview that is too large or whose bytes do not match the format', async () => {
      const service = createDisplayModelService(db, store, createUploadSessionService(store), undefined, async () => 8)
      const model = await upload(service, 'owner')

      await expect(service.reservePreview('owner', model.id, previewInput(webpBytes))).rejects.toMatchObject({ statusCode: 413 })
      const fake = Buffer.from('notwebp')
      await expect(uploadPreview(service, model.id, fake, { requestId: 'preview-fake' })).rejects.toMatchObject({ statusCode: 422 })
    })

    it('signs no preview of another account and no preview of a model without one', async () => {
      const service = createService()
      const model = await upload(service, 'owner')

      await expect(service.createPreviewDownload('owner', model.id)).rejects.toMatchObject({ statusCode: 404 })
      await uploadPreview(service, model.id)
      await expect(service.createPreviewDownload('intruder', model.id)).rejects.toMatchObject({ statusCode: 404 })
      await expect(service.reservePreview('intruder', model.id, previewInput(webpBytes, { requestId: 'preview-x' }))).rejects.toMatchObject({ statusCode: 404 })
    })
  })

  it('records the publish, a rename, and a deletion on the change feed, and pushes each one', async () => {
    const service = createService()
    const feed = createSyncFeedService(db, createChatService(db), [
      { category: 'display-model', changeSetKey: 'displayModels', readItems: (tx, ownerId, ids) => service.readSyncModels(tx, ownerId, ids), backfillChanges: (tx, ownerId) => service.backfillChanges(tx, ownerId) },
    ])
    const pushes: unknown[] = []
    service.onSyncPush(push => pushes.push(push.event.changes.displayModels?.map(model => [model.name, model.deletedAt !== null])))

    // A pending upload stays off the feed.
    await service.reserveUpload('owner', reserveInput(zipBytes, { id: 'pending', requestId: 'req-pending' }))
    const model = await upload(service, 'owner')
    const first = await feed.readChanges('owner', { since: 0 })
    expect(first.changes.displayModels?.map(item => [item.id, item.name])).toEqual([[model.id, model.name]])

    const renamed = await service.rename('owner', model.id, 'Renamed', model.revision)
    await service.remove('owner', model.id, renamed.revision)
    const second = await feed.readChanges('owner', { since: first.cursor })
    expect(second.changes.displayModels?.map(item => [item.name, item.deletedAt !== null])).toEqual([['Renamed', true]])
    expect(pushes).toEqual([[[model.name, false]], [['Renamed', false]], [['Renamed', true]]])
    expect((await feed.readChanges('other', { since: 0 })).changes.displayModels).toEqual([])
  })
})

describe('reserveDisplayModelUploadSchema', () => {
  const input = { id: 'display-model-a', requestId: 'req-1', format: 'live2d-zip', name: 'Hiyori', originalFilename: 'hiyori.zip', byteSize: 1 }

  it('lowers an uppercase digest, so it matches the lowercase digest of the stored bytes', () => {
    const result = safeParse(ReserveDisplayModelUploadSchema, { ...input, sha256: 'AB'.repeat(32) })

    expect(result.success).toBe(true)
    expect(result.output).toMatchObject({ sha256: 'ab'.repeat(32) })
  })

  it.each([
    ['a short digest', 'a'.repeat(63)],
    ['a digest with a non-hex character', `${'a'.repeat(63)}g`],
  ])('rejects %s', (_, sha256) => {
    expect(safeParse(ReserveDisplayModelUploadSchema, { ...input, sha256 }).success).toBe(false)
  })
})
