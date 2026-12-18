import type { Database } from '../../libs/db'
import type { ObjectStore } from '../adapters/object-store'
import type { AccountFileLimits, AccountFilePush } from './account-files'

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

import { safeParse } from 'valibot'
import { beforeEach, describe, expect, it } from 'vitest'

import { mockDB } from '../../libs/mock-db'
import { createAccountFileService, ReserveAccountFileUploadSchema, UpdateAccountFileSchema } from './account-files'
import { createChatService } from './chats'
import { createSyncFeedService } from './sync-feed'
import { createUploadSessionService } from './upload-sessions'

import * as schema from '../../schemas'

function sha256(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}

function createFakeStore() {
  const objects = new Map<string, Buffer>()
  const store = {
    objects,
    async createUploadTarget(input: { Key?: string, ChecksumSHA256?: string }) {
      return { url: `https://store.example.com/${input.Key}`, headers: { 'x-amz-checksum-sha256': input.ChecksumSHA256 ?? '', 'if-none-match': '*' } }
    },
    async createDownloadUrl(key: string) {
      return `https://store.example.com/${key}?download`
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

const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47]), Buffer.from('image')])
const vmdBytes = Buffer.concat([Buffer.from('Vocaloid Motion Data 0002'), Buffer.alloc(8)])

const LIMITS: AccountFileLimits = {
  quotaBytes: 1024,
  maxFileBytes: { 'background': 512, 'backdrop': 512, 'sticker': 64, 'mmd-motion': 512 },
}

function reserveInput(bytes = pngBytes, overrides = {}) {
  return { id: 'file-a', requestId: 'req-1', kind: 'backdrop' as const, name: 'Sunset', contentType: 'image/png' as const, byteSize: bytes.length, sha256: sha256(bytes), metadata: null, ...overrides }
}

describe('accountFileService', () => {
  let db: Database
  let store: ReturnType<typeof createFakeStore>

  function createService(limits = LIMITS) {
    return createAccountFileService(db, store, createUploadSessionService(store), async () => limits)
  }

  function createFeed(service: ReturnType<typeof createService>) {
    return createSyncFeedService(db, createChatService(db), [
      { category: 'file', changeSetKey: 'files', readItems: (tx, ownerId, ids) => service.readSyncFiles(tx, ownerId, ids) },
    ])
  }

  async function upload(service: ReturnType<typeof createService>, owner: string, bytes = pngBytes, overrides = {}) {
    const { upload: target } = await service.reserveUpload(owner, reserveInput(bytes, overrides))
    store.objects.set(new URL(target!.url).pathname.slice(1), bytes)
    return service.completeUpload(owner, target!.uploadId)
  }

  beforeEach(async () => {
    db = await mockDB(schema)
    store = createFakeStore()
  })

  it('lists a file in the feed only after its bytes verify, and pushes the published file', async () => {
    const service = createService()
    const feed = createFeed(service)
    const pushes: AccountFilePush[] = []
    service.onSyncPush(push => pushes.push(push))

    const { upload: target } = await service.reserveUpload('owner', reserveInput())
    // A pending upload stays hidden from other devices.
    expect((await feed.readChanges('owner', { since: 0 })).changes.files).toEqual([])

    store.objects.set(new URL(target!.url).pathname.slice(1), pngBytes)
    const published = await service.completeUpload('owner', target!.uploadId)
    expect(published).toMatchObject({ id: 'file-a', kind: 'backdrop', name: 'Sunset', revision: 1, deletedAt: null })

    const page = await feed.readChanges('owner', { since: 0 })
    expect(page.changes.files).toEqual([published])
    expect(pushes).toEqual([{ userId: 'owner', event: { fromCursor: 0, cursor: 1, changes: { chats: [], messages: [], files: [published] } } }])

    // A completed upload can be completed again, and records nothing new.
    await service.completeUpload('owner', target!.uploadId)
    expect(pushes).toHaveLength(1)
    // Another account sees nothing of it.
    expect((await feed.readChanges('guest', { since: 0 })).changes.files).toEqual([])
  })

  it('records a rename and a deletion in the feed', async () => {
    const service = createService()
    const feed = createFeed(service)
    await upload(service, 'owner')
    const { cursor } = await feed.readChanges('owner', { since: 0 })

    const renamed = await service.update('owner', 'file-a', { name: 'Night', revision: 1 })
    expect(renamed).toMatchObject({ name: 'Night', revision: 2 })
    await expect(service.update('owner', 'file-a', { name: 'Late', revision: 1 })).rejects.toMatchObject({ statusCode: 409 })

    await service.remove('owner', 'file-a', 2)
    const page = await feed.readChanges('owner', { since: cursor })
    expect(page.changes.files).toHaveLength(1)
    expect(page.changes.files?.[0]).toMatchObject({ id: 'file-a', name: 'Night', revision: 3, deletedAt: expect.any(String) })
    await expect(service.createDownload('owner', 'file-a')).rejects.toMatchObject({ statusCode: 404 })
  })

  it('stores the client metadata of a file, returns it in the feed, and changes it only when an update sends it', async () => {
    const service = createService()
    const feed = createFeed(service)
    const metadata = { stickerId: 'custom-1', emotions: ['happy'] }
    const published = await upload(service, 'owner', pngBytes, { kind: 'sticker', metadata })
    expect(published.metadata).toEqual(metadata)
    expect((await feed.readChanges('owner', { since: 0 })).changes.files?.[0].metadata).toEqual(metadata)

    // A rename without metadata keeps it.
    expect((await service.update('owner', 'file-a', { name: 'Smile', revision: 1 })).metadata).toEqual(metadata)
    const changed = await service.update('owner', 'file-a', { name: 'Smile', metadata: { stickerId: 'custom-1', emotions: ['sad'] }, revision: 2 })
    expect(changed).toMatchObject({ revision: 3, metadata: { stickerId: 'custom-1', emotions: ['sad'] } })
    expect((await service.update('owner', 'file-a', { name: 'Smile', metadata: null, revision: 3 })).metadata).toBeNull()

    // A file without metadata reads as `null`.
    expect((await upload(service, 'owner', vmdBytes, { id: 'file-b', requestId: 'req-2', kind: 'mmd-motion', contentType: 'application/x-vmd' })).metadata).toBeNull()
  })

  it('refuses metadata over its size limit', () => {
    const large = { text: 'x'.repeat(4 * 1024) }
    expect(safeParse(ReserveAccountFileUploadSchema, reserveInput(pngBytes, { metadata: large })).success).toBe(false)
    expect(safeParse(UpdateAccountFileSchema, { name: 'Sunset', metadata: large, revision: 1 }).success).toBe(false)
    expect(safeParse(UpdateAccountFileSchema, { name: 'Sunset', metadata: { emotions: ['happy'] }, revision: 1 }).success).toBe(true)
    // A request without metadata stores none.
    const { metadata: _metadata, ...withoutMetadata } = reserveInput()
    const parsed = safeParse(ReserveAccountFileUploadSchema, withoutMetadata)
    expect(parsed.success && parsed.output.metadata).toBeNull()
  })

  it('takes each kind only in its formats and within its size', async () => {
    expect(safeParse(ReserveAccountFileUploadSchema, reserveInput(vmdBytes, { kind: 'mmd-motion', contentType: 'application/x-vmd' })).success).toBe(true)
    expect(safeParse(ReserveAccountFileUploadSchema, reserveInput(pngBytes, { kind: 'mmd-motion' })).success).toBe(false)
    expect(safeParse(ReserveAccountFileUploadSchema, reserveInput(vmdBytes, { kind: 'sticker', contentType: 'application/x-vmd' })).success).toBe(false)

    const service = createService()
    await expect(service.reserveUpload('owner', reserveInput(Buffer.alloc(65), { kind: 'sticker' }))).rejects.toMatchObject({ statusCode: 413 })
  })

  it('refuses an upload over the account quota', async () => {
    const service = createService({ ...LIMITS, quotaBytes: pngBytes.length + 4 })
    await upload(service, 'owner')
    await expect(service.reserveUpload('owner', reserveInput(pngBytes, { id: 'file-b', requestId: 'req-2' }))).rejects.toMatchObject({ statusCode: 402 })
  })

  it('aborts an upload whose bytes are not of its format', async () => {
    const service = createService()
    const { upload: target } = await service.reserveUpload('owner', reserveInput(vmdBytes))
    store.objects.set(new URL(target!.url).pathname.slice(1), vmdBytes)
    await expect(service.completeUpload('owner', target!.uploadId)).rejects.toMatchObject({ statusCode: 422 })
  })

  it('marks every file of a deleted account as deleted', async () => {
    const service = createService()
    await upload(service, 'owner')
    await service.deleteAllForUser('owner')
    await expect(service.createDownload('owner', 'file-a')).rejects.toMatchObject({ statusCode: 404 })
    // A retry changes nothing.
    await service.deleteAllForUser('owner')
  })
})
