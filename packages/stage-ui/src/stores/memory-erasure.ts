import type { MemoryEntry, MemoryErasureItem, MemoryErasurePreview, MemoryRange, MemoryRevision } from '../types/memory'

import { defineStore } from 'pinia'
import { v7 as uuidv7 } from 'uuid'

import { memoryRepo } from '../database/repos/memory.repo'
import { includesMultipleFacts, inMemoryScope, isMemoryCandidate, planMemoryRedactions } from '../libs/memory-redaction'
import { useAuthStore } from './auth'
import { useChatSessionStore } from './chat/session-store'
import { useMemoryStore } from './memory'
import { useTrashStore } from './trash'

function revisions(entry: MemoryEntry): MemoryRevision[] {
  return entry.history ? [entry, ...entry.history.toReversed()] : [entry]
}

function sameScope(entry: MemoryEntry, other: MemoryEntry) {
  if (other.persona !== entry.persona)
    return false
  const sources = revisions(other).flatMap(v => [v.source, v.requestSource]).filter(source => !!source)
  if (!sources.length)
    return !revisions(entry).some(v => v.source?.task || v.requestSource?.task)

  // Each selected memory includes all of its revisions. A match in one task cannot authorize a different task.
  return sources.every(source => inMemoryScope({
    persona: other.persona ?? '',
    sessionId: source.sessionId,
    task: !!source.task,
  }, entry))
}

function memoryItem(entry: MemoryEntry): MemoryErasureItem {
  return {
    key: entry.id,
    kind: 'memory',
    persona: entry.persona,
    text: revisions(entry).map(v => [...new Set([v.description, v.body])].filter(Boolean).join('\n')).join('\n\n'),
  }
}

/** Bind the confirmation to the exact data displayed, without keeping a second plaintext copy. */
async function fingerprint(data: object) {
  const bytes = new TextEncoder().encode(JSON.stringify(data))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest)).join('.')
}

/** Only Settings can expand a search beyond the original character and confirm irreversible removal. */
export const useMemoryErasureStore = defineStore('memory-erasure', () => {
  const memory = useMemoryStore()
  const sessions = useChatSessionStore()
  const trash = useTrashStore()
  const auth = useAuthStore()
  let ticket: { token: string, digest: string, memories: string, expanded: boolean, id: string, selectedMemoryIds: string[] } | undefined
  let generation = 0

  async function inspect(id: string, expanded: boolean, selectedMemoryIds: readonly string[]) {
    const owner = auth.userId
    const sessionVersion = auth.sessionVersion
    const stored = await memoryRepo.list()
    const available = stored.filter(entry => !entry.persona || !trash.deletedCharacterIds.has(entry.persona))
    const entry = available.find(item => item.id === id)
    if (!entry)
      return
    const notes = available.filter((other) => {
      if (entry.erasurePending || entry.id === other.id || other.erasurePending || includesMultipleFacts(other.body))
        return false
      if (!expanded && !sameScope(entry, other))
        return false
      return isMemoryCandidate(memoryItem(other).text, entry)
    })
    const selected = new Set(selectedMemoryIds)
    const additional = notes.filter(note => selected.has(note.id))
    if (additional.length !== selected.size)
      return
    const facts = [entry, ...additional]
    const merged = new Set(facts.flatMap(fact => fact.mergedIds ?? []))
    // A merged ID belongs to a tombstone. Never erase an independent live entry under that ID.
    if (stored.some(item => merged.has(item.id)))
      return
    const versions = new Map(facts.map(fact => [fact.id, fact.updatedAt]))
    if (merged.size) {
      const snapshot = await memoryRepo.readForSync()
      if (snapshot.entries.some(item => merged.has(item.id)))
        return
      for (const member of merged) {
        const version = snapshot.versions.get(member)
        if (version !== undefined)
          versions.set(member, version)
      }
    }
    const histories = await sessions.listMemoryMessages(session =>
      !trash.deletedCharacterIds.has(session.persona) && (expanded || !entry.persona || inMemoryScope(session, entry)))
    const plan = planMemoryRedactions(entry, histories, expanded, additional)
    const targets = entry.erasurePending ? plan.targets : [memoryItem(entry), ...plan.targets]
    const candidates = [...notes.map(memoryItem), ...plan.candidates]
    const memories = await fingerprint({ owner, sessionVersion, entry, notes, expanded })
    const digest = await fingerprint({ memories, targets, candidates, versions: [...versions] })
    if (owner !== auth.userId || sessionVersion !== auth.sessionVersion)
      return
    const ids = [...facts.map(fact => fact.id), ...merged]
    return { targets, candidates, digest, memories, plan, ids, versions, owner, sessionVersion }
  }

  async function previewErasure(id: string, expanded: boolean, selected?: readonly string[]): Promise<MemoryErasurePreview> {
    const current = ++generation
    const previous = ticket
    ticket = undefined
    const selectedMemoryIds = [...new Set(selected)]
    const result = await inspect(id, expanded, selectedMemoryIds)
    if (!result || current !== generation)
      throw new Error('This memory is no longer available.')
    // A new source list can follow a new selection. A changed memory requires a fresh choice.
    if (selected && previous?.id === id && previous.expanded === expanded && previous.memories !== result.memories)
      throw new Error('The memories changed. Review them again.')
    const token = uuidv7()
    ticket = { token, id, digest: result.digest, memories: result.memories, expanded, selectedMemoryIds }
    return { id, token, selectedMemoryIds: [...selectedMemoryIds], targets: result.targets, candidates: result.candidates }
  }

  async function erase(preview: MemoryErasurePreview, selectedKeys: string[], ranges?: Record<string, MemoryRange>) {
    if (!ticket || preview.id !== ticket.id || preview.token !== ticket.token)
      return false
    const confirmed = ticket
    ticket = undefined
    const selected = new Set(selectedKeys)
    const current = await inspect(confirmed.id, confirmed.expanded, confirmed.selectedMemoryIds)
    if (!current || current.digest !== confirmed.digest || current.owner !== auth.userId || current.sessionVersion !== auth.sessionVersion)
      return false
    const optional = new Set(current.candidates.map(item => item.key))
    if (selectedKeys.some(key => !optional.has(key)))
      return false
    // Only a preview that includes the sources of every selected memory can authorize deletion.
    const reviewed = new Set(confirmed.selectedMemoryIds)
    if (current.candidates.some(item => item.kind === 'memory' && selected.has(item.key) !== reviewed.has(item.key)))
      return false
    try {
      const changes = current.plan.apply([...selected], ranges)
      return await memory.eraseConfirmed(current.ids, current.versions, changes.length
        ? async commit => current.owner === auth.userId && current.sessionVersion === auth.sessionVersion && sessions.applyMemoryRedactions(changes, commit)
        : undefined)
    }
    catch (error) {
      if (error instanceof RangeError)
        return false
      throw error
    }
  }

  function cancelErasure() {
    generation++
    ticket = undefined
  }

  return { previewErasure, erase, cancelErasure }
})
