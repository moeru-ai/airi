import type { ChatSource } from '@proj-airi/chat-importers'

import type { MigrationCharacterKey, MigrationPlan } from '../libs/chat-migration'

import { defineProfileSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { chunk } from 'es-toolkit'
import { nanoid } from 'nanoid'
import { defineStore } from 'pinia'
import { computed } from 'vue'

import { historyItemsOf } from '../libs/chat-migration'
import { useChatSessionStore } from './chat/session-store'
import { useMemoryStore } from './memory'
import { useAiriCardStore } from './modules/airi-card'

// The settings that this module reads and writes.
defineProfileSetting('chat-migration', 'batches', { syncGroup: 'none' })

/**
 * One import from another AI app, as the device records it. The sessions of the import carry its id in their
 * metadata, so the record lists only what has no such link.
 */
export interface MigrationBatch {
  id: string
  /** The app of the export. `paste` is an import of a pasted reply without a file. */
  source: ChatSource | 'paste'
  /** The product name that a pasted reply gives for itself, for example `Grok`. */
  sourceName?: string
  fileName?: string
  importedAt: number
  /** The characters that the import created. */
  characterIds: string[]
  /** The memory entries that the import added. */
  memoryIds: string[]
}

/** How far an import is, for a progress bar. `total` counts chats. */
export interface MigrationProgress {
  done: number
  total: number
}

/**
 * The sessions that one `addImportedSessions` call writes. The session store sends its state to every window
 * after each call, so a small group keeps each message small.
 */
const sessionsPerWrite = 50

/**
 * Imports from other AI apps: runs an import plan, lists the imports of this device, and deletes one import.
 *
 * The list is in localStorage. Sessions, characters, and memory entries stay in their own stores.
 * See `docs/ai/adr/2026-12-05-migrate-from-other-ai-apps.md`.
 */
export const useChatMigrationStore = defineStore('chat-migration', () => {
  const batches = useProfileSetting<MigrationBatch[]>('chat-migration.batches', [])
  const sessions = useChatSessionStore()
  const memory = useMemoryStore()
  const cards = useAiriCardStore()

  /** The count of sessions that each import still has. */
  const sessionCounts = computed(() => {
    const counts: Record<string, number> = {}
    for (const meta of Object.values(sessions.sessionMetas)) {
      if (meta.imported)
        counts[meta.imported.batchId] = (counts[meta.imported.batchId] ?? 0) + 1
    }
    return counts
  })

  /** The ids of the characters that hold the sessions of each import, so a page can tell where the chats are. */
  const chatCharacterIds = computed(() => {
    const ids: Record<string, string[]> = {}
    for (const meta of Object.values(sessions.sessionMetas)) {
      if (!meta.imported)
        continue
      const list = ids[meta.imported.batchId] ??= []
      if (!list.includes(meta.characterId))
        list.push(meta.characterId)
    }
    return ids
  })

  function saveBatch(batch: MigrationBatch) {
    batches.value = [...batches.value.filter(item => item.id !== batch.id), { ...batch }]
  }

  /**
   * Runs a plan: creates its characters, writes its chats, and adds its memory entries.
   *
   * The batch is recorded before the first write, and again after each step. When a step fails, the error
   * goes to the caller, and the batch lists what the import added until then. The owner can delete that batch.
   */
  async function run(plan: MigrationPlan, origin: Pick<MigrationBatch, 'source' | 'sourceName' | 'fileName'>, onProgress?: (progress: MigrationProgress) => void) {
    const batch: MigrationBatch = { id: nanoid(), ...origin, importedAt: Date.now(), characterIds: [], memoryIds: [] }
    saveBatch(batch)

    const characterIds = new Map<MigrationCharacterKey, string>()
    if (plan.existingTargetId)
      characterIds.set('main', plan.existingTargetId)
    for (const character of plan.characters) {
      const id = await cards.addCard({
        name: character.name,
        version: '1.0.0',
        description: character.description ?? '',
        systemPrompt: character.systemPrompt ?? '',
      }, 'migration')
      characterIds.set(character.key, id)
      batch.characterIds.push(id)
      saveBatch(batch)
    }

    const total = plan.chats.length
    let done = 0
    onProgress?.({ done, total })
    for (const [key, characterId] of characterIds) {
      const chats = plan.chats.filter(item => item.character === key).map(item => item.chat)
      for (const group of chunk(chats, sessionsPerWrite)) {
        await sessions.addImportedSessions(characterId, { source: origin.source, batchId: batch.id }, group.map(chat => ({
          title: chat.title,
          createdAt: chat.createdAt,
          updatedAt: chat.updatedAt,
          messages: historyItemsOf(chat),
        })))
        done += group.length
        onProgress?.({ done, total })
      }
    }

    // The batch records the memory ids before the write, so the deletion of a failed import removes each stored entry.
    await memory.addEntries(plan.memories.map(entry => ({
      description: entry.description,
      body: entry.body,
      persona: entry.character ? characterIds.get(entry.character) : undefined,
      date: entry.date,
    })), (ids) => {
      batch.memoryIds = ids
      saveBatch(batch)
    })
    return batch
  }

  /**
   * Deletes one import: its sessions, its memory entries, and each character that it created and that has no
   * other chat with text. A character that the owner used for new chats stays, with those chats.
   */
  async function remove(batchId: string) {
    const batch = batches.value.find(item => item.id === batchId)
    const metas = Object.values(sessions.sessionMetas)
    const ofBatch = (meta: typeof metas[number]) => meta.imported?.batchId === batchId

    const emptyCharacterIds = (batch?.characterIds ?? []).filter(characterId =>
      metas.filter(meta => meta.characterId === characterId).every(meta => ofBatch(meta) || !meta.summary?.firstText),
    )
    const emptied = new Set(emptyCharacterIds)

    // The sessions of a character that goes away leave no empty replacement session.
    const withCharacter = metas.filter(meta => emptied.has(meta.characterId)).map(meta => meta.sessionId)
    const others = metas.filter(meta => ofBatch(meta) && !emptied.has(meta.characterId)).map(meta => meta.sessionId)
    if (withCharacter.length)
      await sessions.deleteSessions(withCharacter, { leaveEmpty: true })
    if (others.length)
      await sessions.deleteSessions(others)

    // The undo of an import deletes its characters for good. Their chats are gone already, so the recycle bin keeps nothing.
    for (const characterId of emptyCharacterIds)
      await cards.removeCard(characterId, { permanent: true })

    const memoryIds = new Set(batch?.memoryIds)
    // A character that goes away can also hold entries that it wrote after the import.
    for (const entry of memory.allEntries) {
      if (entry.persona && emptied.has(entry.persona))
        memoryIds.add(entry.id)
    }
    await memory.removeEntries([...memoryIds])

    batches.value = batches.value.filter(item => item.id !== batchId)
  }

  return {
    batches: computed(() => [...batches.value].sort((left, right) => right.importedAt - left.importedAt)),
    sessionCounts,
    chatCharacterIds,
    run,
    remove,
  }
})
