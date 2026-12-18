import type { SyncFile } from '@proj-airi/server-sdk-shared/v2'

import type { AccountFileAdapter } from '../../libs/account-sync/file-kind'
import type { BackgroundEntry } from '../background'

import { prefixStorage } from 'unstorage'
import { maxLength, minLength, object, optional, picklist, pipe, safeParse, string } from 'valibot'

import { listRawItems, storage } from '../../database/storage'

/** The chat backgrounds of `stores/background.ts`. They live in the device pool, so every profile reads them. */
const backgroundFiles = prefixStorage(storage, 'device')
export const BACKGROUND_ID_PREFIX = 'bg-'

/** The types of background that sync. A built-in background ships with the app. */
type SyncedBackgroundType = Exclude<BackgroundEntry['type'], 'builtin'>
const SYNCED_TYPES = new Set<BackgroundEntry['type']>(['scene', 'journal', 'selfie'] satisfies SyncedBackgroundType[])

/** The account takes at most 4 KiB of metadata, so a long prompt syncs cut to this length. */
const PROMPT_MAX_LENGTH = 2048

/**
 * The account metadata of a journal or selfie image: the character that it belongs to and how it was made.
 * A scene background has no metadata, so the files of the scenes that synced before this field stay unchanged.
 */
const CharacterImageMetadataSchema = object({
  type: picklist(['journal', 'selfie']),
  characterId: pipe(string(), minLength(1), maxLength(256)),
  prompt: optional(pipe(string(), maxLength(PROMPT_MAX_LENGTH))),
  remixId: optional(pipe(string(), maxLength(256))),
})

function metadataOf(entry: BackgroundEntry): Record<string, unknown> | undefined {
  if (entry.type === 'scene' || !entry.characterId)
    return undefined
  return {
    type: entry.type,
    characterId: entry.characterId,
    ...(entry.prompt ? { prompt: entry.prompt.slice(0, PROMPT_MAX_LENGTH) } : {}),
    ...(entry.remixId ? { remixId: entry.remixId } : {}),
  }
}

/** The fields of a local entry that the account file gives. `undefined` for metadata that this client cannot read. */
function fieldsOf(file: SyncFile): Pick<BackgroundEntry, 'type' | 'characterId' | 'title' | 'prompt' | 'remixId'> | undefined {
  if (!file.metadata)
    return { type: 'scene', characterId: null, title: file.name, prompt: undefined, remixId: undefined }
  const metadata = safeParse(CharacterImageMetadataSchema, file.metadata)
  if (!metadata.success)
    return undefined
  return { type: metadata.output.type, characterId: metadata.output.characterId, title: file.name, prompt: metadata.output.prompt, remixId: metadata.output.remixId }
}

/**
 * The chat backgrounds as the `background` kind of the account files: the shared scene backgrounds, and the journal
 * and selfie images of each character.
 *
 * A journal or selfie image keeps its character and its prompt in the metadata of the account file. A journal image
 * without a character stays on the device, because no other device can show it.
 *
 * The device pool is shared by every profile. A background that came from one account, or that one account took,
 * carries `accountOwnerId`, and no other account takes it or removes it.
 */
export const backgroundFileAdapter: AccountFileAdapter = {
  kind: 'background',

  async list(accountId) {
    return (await listRawItems<BackgroundEntry>(backgroundFiles, BACKGROUND_ID_PREFIX))
      .filter(([, entry]) => SYNCED_TYPES.has(entry.type)
        && (entry.type === 'scene' || !!entry.characterId)
        && (!entry.accountOwnerId || entry.accountOwnerId === accountId))
      .map(([id, entry]) => ({
        localId: id,
        name: entry.title,
        metadata: metadataOf(entry),
        readBytes: async () => entry.blob instanceof Blob ? entry.blob : undefined,
      }))
  },

  async applyRemote(file, localId, accountId) {
    const fields = fieldsOf(file)
    // Metadata of a later client that this client cannot read. The entry stays out until this client reads it.
    if (!fields)
      return
    const existing = await backgroundFiles.getItemRaw<BackgroundEntry>(localId)
    if (existing) {
      const next = { ...existing, ...fields }
      if (next.title !== existing.title || next.type !== existing.type || next.characterId !== existing.characterId || next.prompt !== existing.prompt || next.remixId !== existing.remixId)
        await backgroundFiles.setItemRaw<BackgroundEntry>(localId, next)
      return
    }
    await backgroundFiles.setItemRaw<BackgroundEntry>(localId, {
      id: localId,
      ...fields,
      createdAt: Date.parse(file.createdAt),
      accountOwnerId: accountId,
    })
  },

  async removeRemote(localId, accountId) {
    const existing = await backgroundFiles.getItemRaw<BackgroundEntry>(localId)
    if (existing?.accountOwnerId === accountId)
      await backgroundFiles.removeItem(localId)
  },

  async markUploaded(localId, accountId) {
    const existing = await backgroundFiles.getItemRaw<BackgroundEntry>(localId)
    if (existing && existing.accountOwnerId !== accountId)
      await backgroundFiles.setItemRaw<BackgroundEntry>(localId, { ...existing, accountOwnerId: accountId })
  },

  async storeBytes(localId, bytes) {
    const existing = await backgroundFiles.getItemRaw<BackgroundEntry>(localId)
    if (existing)
      await backgroundFiles.setItemRaw<BackgroundEntry>(localId, { ...existing, blob: bytes })
  },
}
