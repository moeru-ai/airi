import type { ManualResetRefReturn } from '@vueuse/core'
import type { Ref } from 'vue'

import { refManualReset } from '@vueuse/core'
import { getCurrentScope, onScopeDispose, ref, toRaw, watch } from 'vue'

import {
  idbClear,
  idbDelete,
  idbGetAll,
  idbPut,
  idbPutMany,
  isIndexedDbAvailable,
  openProfileDatabase,
  PROFILE_STORES,
} from './client-db'

export interface StoredCharacterRow<T = unknown> {
  id: string
  card: T
  revision: number
  dirty: 0 | 1
  updatedAt: number
  deletedAt: number | null
}

export interface StoredToolCardRow<T = unknown> {
  key: string
  card: T
  dirty: 0 | 1
  updatedAt: number
  deletedAt: number | null
}

const ENTITY_BROADCAST_CHANNEL = 'airi:client-storage:entities'

type EntityBroadcastMessage
  = | { kind: 'characters-replaced', profileId: string, rows: StoredCharacterRow[] }
    | { kind: 'tool-cards-replaced', profileId: string, rows: StoredToolCardRow[] }

const charactersCache = new Map<string, StoredCharacterRow>()
const toolCardsCache = new Map<string, StoredToolCardRow>()
const characterSubscribers = new Set<() => void>()
const toolCardSubscribers = new Set<() => void>()

let activeEntityProfileId: string | null = null
let pendingEntityWrites: Promise<void> = Promise.resolve()
let entityChannel: BroadcastChannel | null = null
let entityBroadcastEnabled = false

function closeEntityChannel(): void {
  if (entityChannel) {
    try {
      entityChannel.close()
    }
    catch {}
    entityChannel = null
  }
}

function cloneEntity<T>(value: T): T {
  const raw = toRaw(value)
  if (raw === null || raw === undefined || typeof raw !== 'object')
    return raw
  try {
    return structuredClone(raw)
  }
  catch {
    return JSON.parse(JSON.stringify(raw)) as T
  }
}

function ensureEntityChannel(): BroadcastChannel | null {
  if (!entityBroadcastEnabled || typeof BroadcastChannel === 'undefined')
    return null
  if (!entityChannel) {
    entityChannel = new BroadcastChannel(ENTITY_BROADCAST_CHANNEL)
    entityChannel.onmessage = (event: MessageEvent<EntityBroadcastMessage>) => {
      const msg = event.data
      if (!msg || msg.profileId !== activeEntityProfileId)
        return
      if (msg.kind === 'characters-replaced') {
        charactersCache.clear()
        for (const row of msg.rows)
          charactersCache.set(row.id, row)
        for (const listener of characterSubscribers)
          listener()
      }
      else if (msg.kind === 'tool-cards-replaced') {
        toolCardsCache.clear()
        for (const row of msg.rows)
          toolCardsCache.set(row.key, row)
        for (const listener of toolCardSubscribers)
          listener()
      }
    }
  }
  return entityChannel
}

function enqueueEntityWrite(task: () => Promise<void>): void {
  pendingEntityWrites = pendingEntityWrites
    .catch(() => {})
    .then(async () => {
      if (!isIndexedDbAvailable())
        return
      await task()
    })
    .catch((error) => {
      console.warn('[client-storage] Entity IndexedDB write failed:', error)
    })
}

export async function flushEntityCacheWrites(): Promise<void> {
  await pendingEntityWrites
}

export async function hydrateEntityCaches(profileId: string): Promise<void> {
  activeEntityProfileId = profileId
  entityBroadcastEnabled = true
  charactersCache.clear()
  toolCardsCache.clear()
  ensureEntityChannel()

  if (!isIndexedDbAvailable())
    return

  const db = await openProfileDatabase(profileId)
  const [characterRows, toolCardRows] = await Promise.all([
    idbGetAll<StoredCharacterRow>(db, PROFILE_STORES.characters),
    idbGetAll<StoredToolCardRow>(db, PROFILE_STORES.toolCards),
  ])

  for (const row of characterRows) {
    if (row.deletedAt === null)
      charactersCache.set(row.id, row)
  }
  for (const row of toolCardRows) {
    if (row.deletedAt === null)
      toolCardsCache.set(row.key, row)
  }

  for (const listener of characterSubscribers)
    listener()
  for (const listener of toolCardSubscribers)
    listener()
}

export function resetEntityCaches(profileId: string | null = activeEntityProfileId): void {
  activeEntityProfileId = profileId
  entityBroadcastEnabled = false
  closeEntityChannel()
  charactersCache.clear()
  toolCardsCache.clear()
  characterSubscribers.clear()
  toolCardSubscribers.clear()
}

export function readCachedCharactersMap<T>(): Map<string, T> {
  const result = new Map<string, T>()
  for (const [id, row] of charactersCache.entries()) {
    if (row.deletedAt === null)
      result.set(id, cloneEntity(row.card as T))
  }
  return result
}

export function writeCachedCharactersMap<T>(cards: Map<string, T>, options?: { broadcast?: boolean }): void {
  const now = Date.now()
  const nextRows: StoredCharacterRow<T>[] = []
  const nextIds = new Set<string>()

  for (const [id, card] of cards.entries()) {
    nextIds.add(id)
    const previous = charactersCache.get(id)
    const row: StoredCharacterRow<T> = {
      id,
      card: cloneEntity(card),
      revision: previous?.revision ?? 0,
      dirty: 1,
      updatedAt: now,
      deletedAt: null,
    }
    charactersCache.set(id, row)
    nextRows.push(row)
  }

  const removedIds: string[] = []
  for (const existingId of [...charactersCache.keys()]) {
    if (!nextIds.has(existingId)) {
      charactersCache.delete(existingId)
      removedIds.push(existingId)
    }
  }

  const targetProfileId = activeEntityProfileId
  if (targetProfileId) {
    if (options?.broadcast !== false) {
      try {
        ensureEntityChannel()?.postMessage({ kind: 'characters-replaced', profileId: targetProfileId, rows: nextRows } satisfies EntityBroadcastMessage)
      }
      catch {}
    }
    enqueueEntityWrite(async () => {
      const db = await openProfileDatabase(targetProfileId)
      if (nextRows.length === 0) {
        await idbClear(db, PROFILE_STORES.characters)
        return
      }
      await idbPutMany(db, PROFILE_STORES.characters, nextRows)
      await Promise.all(removedIds.map(id => idbDelete(db, PROFILE_STORES.characters, id)))
    })
  }
}

export function seedCachedCharacters<T>(entries: Iterable<[string, T]>): void {
  writeCachedCharactersMap(new Map(entries), { broadcast: false })
}

/**
 * Reactive `Map<string, T>` backed by `profile-<id>.characters` (IndexedDB + boot-hydrated cache).
 */
export function useProfileCharactersRef<T>(options?: { listenToChanges?: boolean }): ManualResetRefReturn<Map<string, T>> {
  const sourceRef = ref<Map<string, T>>(readCachedCharactersMap<T>()) as Ref<Map<string, T>>
  const state = refManualReset<Map<string, T>>(sourceRef)

  const resetToSource = state.reset
  let writingSelf = false
  let applyingExternal = false

  state.reset = () => {
    const empty = new Map<string, T>()
    applyingExternal = true
    try {
      sourceRef.value = empty
      resetToSource()
    }
    finally {
      applyingExternal = false
    }
    writingSelf = true
    try {
      writeCachedCharactersMap(empty, { broadcast: options?.listenToChanges !== false })
    }
    finally {
      writingSelf = false
    }
  }

  watch(state, (nextMap) => {
    if (applyingExternal)
      return
    writingSelf = true
    try {
      sourceRef.value = nextMap
      writeCachedCharactersMap(nextMap, { broadcast: options?.listenToChanges !== false })
    }
    finally {
      writingSelf = false
    }
  }, { deep: true, flush: 'sync' })

  if (options?.listenToChanges !== false) {
    const listener = () => {
      if (writingSelf)
        return
      applyingExternal = true
      try {
        const hydrated = readCachedCharactersMap<T>()
        sourceRef.value = hydrated
        state.value = hydrated
      }
      finally {
        applyingExternal = false
      }
    }
    characterSubscribers.add(listener)
    if (getCurrentScope()) {
      onScopeDispose(() => {
        characterSubscribers.delete(listener)
      })
    }
  }

  return state
}

export function readCachedToolCards<T>(): T[] {
  const result: T[] = []
  for (const row of toolCardsCache.values()) {
    if (row.deletedAt === null)
      result.push(cloneEntity(row.card as T))
  }
  return result
}

export function writeCachedToolCards<T extends { key: string }>(cards: readonly T[], options?: { broadcast?: boolean }): void {
  const now = Date.now()
  const nextRows: StoredToolCardRow<T>[] = []
  const nextKeys = new Set<string>()

  for (const card of cards) {
    nextKeys.add(card.key)
    const row: StoredToolCardRow<T> = {
      key: card.key,
      card: cloneEntity(card),
      dirty: 1,
      updatedAt: now,
      deletedAt: null,
    }
    toolCardsCache.set(card.key, row)
    nextRows.push(row)
  }

  const removedKeys: string[] = []
  for (const existingKey of [...toolCardsCache.keys()]) {
    if (!nextKeys.has(existingKey)) {
      toolCardsCache.delete(existingKey)
      removedKeys.push(existingKey)
    }
  }

  const targetProfileId = activeEntityProfileId
  if (targetProfileId) {
    if (options?.broadcast !== false) {
      try {
        ensureEntityChannel()?.postMessage({ kind: 'tool-cards-replaced', profileId: targetProfileId, rows: nextRows } satisfies EntityBroadcastMessage)
      }
      catch {}
    }
    enqueueEntityWrite(async () => {
      const db = await openProfileDatabase(targetProfileId)
      if (nextRows.length === 0) {
        await idbClear(db, PROFILE_STORES.toolCards)
        return
      }
      await idbPutMany(db, PROFILE_STORES.toolCards, nextRows)
      await Promise.all(removedKeys.map(key => idbDelete(db, PROFILE_STORES.toolCards, key)))
    })
  }
}

export function putCachedToolCard<T extends { key: string }>(card: T): void {
  const row: StoredToolCardRow<T> = {
    key: card.key,
    card: cloneEntity(card),
    dirty: 1,
    updatedAt: Date.now(),
    deletedAt: null,
  }
  toolCardsCache.set(card.key, row)
  const targetProfileId = activeEntityProfileId
  if (targetProfileId) {
    enqueueEntityWrite(async () => {
      const db = await openProfileDatabase(targetProfileId)
      await idbPut(db, PROFILE_STORES.toolCards, row)
    })
  }
}

export function seedCachedToolCards<T extends { key: string }>(cards: readonly T[]): void {
  writeCachedToolCards(cards, { broadcast: false })
}
