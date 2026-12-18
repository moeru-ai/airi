import type { SyncFile } from '@proj-airi/server-sdk-shared/v2'

import type { StickerEntry } from '../../types/sticker'

import { beforeEach, describe, expect, it } from 'vitest'

import { accountFilesRepo } from '../../database/repos/account-files.repo'
import { stickersRepo } from '../../database/repos/stickers.repo'
import { storage } from '../../database/storage'
import { encodeAccountFileId } from '../../libs/account-sync/file-kind'
import { stickerFileAdapter } from './stickers'

function fileOf(assetId: string, metadata: Record<string, unknown> | null, name = 'Wave'): SyncFile {
  return {
    id: encodeAccountFileId(assetId)!,
    kind: 'sticker',
    name,
    contentType: 'image/png',
    byteSize: 3,
    sha256: 'abc',
    metadata,
    revision: 1,
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
    deletedAt: null,
  }
}

function entry(id: string, assetId: string, fields: Partial<StickerEntry> = {}): StickerEntry {
  return { id, assetId, name: 'Wave', emotions: ['happy'], deleted: false, ...fields }
}

beforeEach(async () => {
  await storage.clear('stickers')
  await storage.clear('account-sync')
})

describe('stickerFileAdapter', () => {
  it('lists each imported sticker as its image with the entry and emotions, and leaves out bundled and deleted ones', async () => {
    await stickersRepo.save(entry('custom-1', 'image-1', { emotions: ['happy', 'thanks'] }))
    await stickersRepo.save(entry('custom-2', 'image-2', { deleted: true }))
    await stickersRepo.save(entry('happy', 'happy', { name: 'Renamed bundled sticker' }))
    await stickersRepo.saveImage('image-1', new Blob(['png'], { type: 'image/png' }))

    const listed = await stickerFileAdapter.list('owner')

    expect(listed.map(({ localId, name, metadata }) => ({ localId, name, metadata }))).toEqual([
      { localId: 'image-1', name: 'Wave', metadata: { stickerId: 'custom-1', emotions: ['happy', 'thanks'] } },
    ])
    expect(await (await listed[0].readBytes())?.text()).toBe('png')
  })

  it('adds a sticker of the account without its image, and skips metadata that it cannot read', async () => {
    await stickerFileAdapter.applyRemote(fileOf('image-1', { stickerId: 'custom-1', emotions: ['sad'] }, 'Rain'), 'image-1', 'owner')
    await stickerFileAdapter.applyRemote(fileOf('image-2', { stickerId: 'happy', emotions: ['sad'] }), 'image-2', 'owner')
    await stickerFileAdapter.applyRemote(fileOf('image-3', null), 'image-3', 'owner')
    await stickerFileAdapter.applyRemote(fileOf('image-4', { stickerId: 'custom-4', emotions: ['unknown'] }), 'image-4', 'owner')

    expect(await stickersRepo.listEntries()).toEqual([entry('custom-1', 'image-1', { name: 'Rain', emotions: ['sad'] })])
    expect(await stickersRepo.getImage('image-1')).toBeNull()
  })

  it('keeps a sticker that the user deleted here deleted', async () => {
    await stickersRepo.save(entry('custom-1', 'image-1', { deleted: true }))

    await stickerFileAdapter.applyRemote(fileOf('image-2', { stickerId: 'custom-1', emotions: ['happy'] }), 'image-2', 'owner')

    expect(await stickersRepo.get('custom-1')).toMatchObject({ assetId: 'image-1', deleted: true })
  })

  it('shows the newest image of a device that missed two replacements, after the removal of its old image arrives first', async () => {
    await stickersRepo.save(entry('custom-1', 'image-a'))

    // The feed keeps the latest change of each file: the removal of A, then C, then the removal of B.
    await stickerFileAdapter.removeRemote('image-a', 'owner')
    await stickerFileAdapter.applyRemote(fileOf('image-c', { stickerId: 'custom-1', emotions: ['happy'] }), 'image-c', 'owner')
    await stickerFileAdapter.removeRemote('image-b', 'owner')

    expect(await stickersRepo.get('custom-1')).toEqual(entry('custom-1', 'image-c'))
  })

  it('removes a sticker whose shown image left the account, and keeps the image', async () => {
    await stickersRepo.save(entry('custom-1', 'image-1'))
    await stickersRepo.saveImage('image-1', new Blob(['png']))

    await stickerFileAdapter.removeRemote('image-0', 'owner')
    expect(await stickersRepo.get('custom-1')).toEqual(entry('custom-1', 'image-1'))

    await stickerFileAdapter.removeRemote('image-1', 'owner')
    expect(await stickersRepo.get('custom-1')).toBeNull()
    expect(await stickersRepo.getImage('image-1')).not.toBeNull()
  })

  it('retires the replaced images only after the account holds the new one', async () => {
    await stickersRepo.setRetired('image-c', ['image-b', 'image-a'])
    expect(await accountFilesRepo.listDeletions()).toEqual([])

    await stickerFileAdapter.markUploaded('image-c', 'owner')

    expect(await accountFilesRepo.listDeletions()).toEqual([
      { kind: 'sticker', localId: 'image-b' },
      { kind: 'sticker', localId: 'image-a' },
    ])
    expect(await stickersRepo.getRetired('image-c')).toEqual([])
  })
})
