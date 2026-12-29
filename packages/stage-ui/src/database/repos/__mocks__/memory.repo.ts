import type { MemoryEntry, MemoryWrite } from '../../../types/memory'

import { v7 as uuidv7 } from 'uuid'

/** In-memory long-term memory for Node tests, which have no IndexedDB. */
const entries = new Map<string, MemoryEntry>()

export const memoryRepo = {
  async list() {
    return [...entries.values()].sort((left, right) => left.updatedAt - right.updatedAt)
  },
  async add(added: MemoryEntry[]) {
    for (const entry of added)
      entries.set(entry.id, entry)
  },
  async write(input: MemoryWrite, persona: string, updatedAt: number) {
    const own = input.id ? entries.get(input.id) : undefined
    const entry: MemoryEntry = { id: own?.persona === persona ? own.id : uuidv7(), description: input.description, body: input.body, persona, updatedAt }
    entries.set(entry.id, entry)
    return entry
  },
  async makeGeneral(id: string, updatedAt: number, expectedVersion: number) {
    const stored = entries.get(id)
    if (!stored?.persona || stored.disabled || stored.updatedAt !== expectedVersion)
      return false
    const { persona: _card, ...general } = stored
    entries.set(id, { ...general, updatedAt })
    return true
  },
  async setDisabled(id: string, disabled: boolean, updatedAt: number, persona?: string) {
    const stored = entries.get(id)
    if (!stored || (persona !== undefined && (stored.persona !== persona || !disabled)))
      return false
    entries.set(id, { ...stored, disabled, updatedAt })
    return true
  },
  async remove(ids: string[]) {
    for (const id of ids)
      entries.delete(id)
  },
  async clear() {
    entries.clear()
  },
}
