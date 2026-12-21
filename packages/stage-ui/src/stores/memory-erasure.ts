import type { MemoryEntry, MemoryErasureItem, MemoryErasurePreview, MemoryRange } from '../types/memory'

import { defineStore } from 'pinia'
import { v7 as uuidv7 } from 'uuid'

import { memoryRepo } from '../database/repos/memory.repo'
import { includesMultipleFacts, inMemoryScope, isMemoryCandidate, planMemoryRedactions } from '../libs/memory-redaction'
import { useAuthStore } from './auth'
import { useChatSessionStore } from './chat/session-store'
import { useMemoryStore } from './memory'
import { useTrashStore } from './trash'

function memoryItem(entry: MemoryEntry): MemoryErasureItem {
  return {
    key: entry.id,
    kind: 'memory',
    persona: entry.persona,
    text: [entry, ...entry.history ?? []].map(v => [...new Set([v.description, v.body])].filter(Boolean).join('\n')).join('\n\n'),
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
  let ticket: { token: string, digest: string, expanded: boolean, id: string } | undefined
  let generation = 0

  async function inspect(id: string, expanded: boolean) {
    const owner = auth.userId
    const stored = await memoryRepo.list()
    const available = stored.filter(entry => !entry.persona || !trash.deletedCharacterIds.has(entry.persona))
    const entry = available.find(item => item.id === id)
    if (!entry)
      return
    const histories = await sessions.listMemoryMessages(session =>
      !trash.deletedCharacterIds.has(session.persona) && (expanded || !entry.persona || inMemoryScope(session, entry)))
    if (owner !== auth.userId)
      return
    const plan = planMemoryRedactions(entry, histories, expanded)
    const notes = available.filter((other) => {
      if (entry.erasurePending || entry.id === other.id || other.erasurePending || other.history?.length || other.source || includesMultipleFacts(other.body))
        return false
      if (!expanded && (other.persona !== entry.persona || entry.source?.task))
        return false
      return isMemoryCandidate(memoryItem(other).text, entry)
    })
    const targets = entry.erasurePending ? plan.targets : [memoryItem(entry), ...plan.targets]
    const candidates = [...notes.map(memoryItem), ...plan.candidates]
    const digest = await fingerprint({ owner, entry, notes, targets, candidates, expanded })
    return { targets, candidates, digest, plan, versions: new Map(stored.map(item => [item.id, item.updatedAt])), owner }
  }

  async function previewErasure(id: string, expanded: boolean): Promise<MemoryErasurePreview> {
    const current = ++generation
    ticket = undefined
    const result = await inspect(id, expanded)
    if (!result || current !== generation)
      throw new Error('This memory is no longer available.')
    const token = uuidv7()
    ticket = { token, id, digest: result.digest, expanded }
    return { id, token, targets: result.targets, candidates: result.candidates }
  }

  async function erase(preview: MemoryErasurePreview, selectedKeys: string[], ranges?: Record<string, MemoryRange>) {
    if (!ticket || preview.id !== ticket.id || preview.token !== ticket.token)
      return false
    const confirmed = ticket
    ticket = undefined
    const selected = new Set(selectedKeys)
    const current = await inspect(confirmed.id, confirmed.expanded)
    if (!current || current.digest !== confirmed.digest || current.owner !== auth.userId)
      return false
    if (selectedKeys.some(key => !current.candidates.some(item => item.key === key)))
      return false
    const ids = [confirmed.id, ...current.candidates.filter(item => item.kind === 'memory' && selected.has(item.key)).map(item => item.key)]
    try {
      const changes = current.plan.apply([...selected], ranges)
      const versions = new Map(ids.map(id => [id, current.versions.get(id)!]))
      return await memory.eraseConfirmed(ids, versions, async () =>
        current.owner === auth.userId && (!changes.length || await sessions.applyMemoryRedactions(changes)))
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
