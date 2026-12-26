import type { ManualResetRefReturn } from '@vueuse/core'
import type { Ref } from 'vue'

import type { StoredCharacterRow, StoredToolCardRow } from './client-db'

import { refManualReset } from '@vueuse/core'
import { isEqual } from 'es-toolkit'
import { getCurrentScope, onScopeDispose, ref, toRaw, watch } from 'vue'

import { isIndexedDbAvailable, profileDatabase } from './client-db'
import { compareSerialized, LiveTable } from './live-table'

const characterSubscribers = new Set<() => void>()

/** `profile-<id>.characters`, read synchronously. Other windows change it through the same table. */
const characters = new LiveTable<StoredCharacterRow>({
  keyOf: row => row.id,
  compareTie: (a, b) => compareSerialized([a.deletedAt, a.card], [b.deletedAt, b.card]) || (a.revision - b.revision),
  onChange: () => {
    for (const listener of [...characterSubscribers])
      listener()
  },
})

/** `profile-<id>.tool_cards`, read synchronously. The tool card store reads it once when it starts. */
const toolCards = new LiveTable<StoredToolCardRow>({
  keyOf: row => row.key,
  compareTie: (a, b) => compareSerialized([a.deletedAt, a.card], [b.deletedAt, b.card]),
  onChange: () => {},
})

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

export async function flushEntityCacheWrites(): Promise<void> {
  await Promise.all([characters.flush(), toolCards.flush()])
}

export async function hydrateEntityCaches(profileId: string): Promise<void> {
  const database = isIndexedDbAvailable() ? profileDatabase(profileId) : null
  await Promise.all([
    characters.hydrate(database?.characters ?? null),
    toolCards.hydrate(database?.tool_cards ?? null),
  ])
}

/** Empties the caches and drops the subscribers. Writes stay in memory until the next hydration. Tests call this. */
export function resetEntityCaches(): void {
  characters.detach()
  toolCards.detach()
  characterSubscribers.clear()
}

export function readCachedCharactersMap<T>(): Map<string, T> {
  const result = new Map<string, T>()
  for (const row of characters.values()) {
    if (row.deletedAt === null)
      result.set(row.id, cloneEntity(row.card as T))
  }
  return result
}

/**
 * The ids of the cards that this profile deleted. Each one has a stored record with `deletedAt`.
 *
 * The card sync sends a deletion only for these ids. A card that has no record at all was never on this profile, or
 * its records were lost, so the sync downloads it again.
 */
export function readDeletedCharacterIds(): Set<string> {
  const deleted = new Set<string>()
  for (const row of characters.values()) {
    if (row.deletedAt !== null)
      deleted.add(row.id)
  }
  return deleted
}

/**
 * Replaces the stored cards with `cards`. Only the cards that changed get a new version, so a window that writes its
 * map does not replace the newer card that another window wrote meanwhile.
 *
 * A card that leaves the map keeps its record with `deletedAt`. This record is the only signal that the card sync
 * reads as a deletion.
 */
export function writeCachedCharactersMap<T>(cards: Map<string, T>): void {
  const put: StoredCharacterRow[] = []
  for (const [id, card] of cards.entries()) {
    const previous = characters.get(id)
    if (previous && previous.deletedAt === null && isEqual(previous.card, toRaw(card)))
      continue
    put.push({
      id,
      card: cloneEntity(card),
      revision: previous?.revision ?? 0,
      dirty: 1,
      updatedAt: characters.stamp(),
      deletedAt: null,
    })
  }
  for (const row of characters.values()) {
    if (row.deletedAt !== null || cards.has(row.id))
      continue
    const deletedAt = characters.stamp()
    put.push({ ...row, dirty: 1, updatedAt: deletedAt, deletedAt })
  }
  characters.commit({ put })
}

/**
 * Removes every stored card and every deletion record. Only a reset of the device data uses it.
 *
 * The reset keeps the copies in the account, so it must not leave deletion records that the next sync sends.
 */
export function clearCachedCharacters(): void {
  characters.commit({ remove: [...characters.keys()] })
}

export function seedCachedCharacters<T>(entries: Iterable<[string, T]>): void {
  writeCachedCharactersMap(new Map(entries))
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
      clearCachedCharacters()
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
      writeCachedCharactersMap(nextMap)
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
  for (const row of toolCards.values()) {
    if (row.deletedAt === null)
      result.push(cloneEntity(row.card as T))
  }
  return result
}

/** Replaces the stored tool cards with `cards`. Only the cards that changed get a new version. */
export function writeCachedToolCards<T extends { key: string }>(cards: readonly T[]): void {
  const put: StoredToolCardRow[] = []
  const nextKeys = new Set<string>()
  for (const card of cards) {
    nextKeys.add(card.key)
    const previous = toolCards.get(card.key)
    if (previous && previous.deletedAt === null && isEqual(previous.card, toRaw(card)))
      continue
    put.push({
      key: card.key,
      card: cloneEntity(card),
      dirty: 1,
      updatedAt: toolCards.stamp(),
      deletedAt: null,
    })
  }
  const remove = [...toolCards.keys()].filter(key => !nextKeys.has(key))
  toolCards.commit({ put, remove })
}

export function putCachedToolCard<T extends { key: string }>(card: T): void {
  toolCards.commit({
    put: [{
      key: card.key,
      card: cloneEntity(card),
      dirty: 1,
      updatedAt: toolCards.stamp(),
      deletedAt: null,
    }],
  })
}

export function seedCachedToolCards<T extends { key: string }>(cards: readonly T[]): void {
  writeCachedToolCards(cards)
}
