import type { ConflictCopy, ReconcileInput, SyncState } from '../document-sync'

import { isEqual } from 'es-toolkit'
import { safeParse } from 'valibot'

import { reconcile } from '../document-sync'
import { GENERAL_MEMORY_DOCUMENT_ID, MAX_MERGED_IDS, memoryValueSchema } from './protocol'

function memoryOf(value: unknown) {
  if (!value)
    return
  const parsed = safeParse(memoryValueSchema, value)
  return parsed.success ? parsed.output : undefined
}

function hasMembers(value: unknown) {
  return !!value && typeof value === 'object' && 'mergedIds' in value
}

/**
 * A move changes two documents. If a pause races the move, keep the shared entry disabled.
 * Compare the resolved fields against the observed revisions so a later edit still causes a conflict.
 */
export function reconcileMemories(input: ReconcileInput) {
  const general = GENERAL_MEMORY_DOCUMENT_ID
  const local = { ...input.local }
  const state: SyncState = { documents: { ...input.state.documents } }
  const remote = new Map(input.remote.documents.map(doc => [doc.id, new Map(doc.fields.map(field => [field.key, field]))]))
  const touched = new Set<string>()
  function editDocument(id: string) {
    if (touched.has(id))
      return
    touched.add(id)
    local[id] = { ...input.local[id] }
    const previous = input.state.documents[id]
    state.documents[id] = { revision: previous?.revision ?? 0, fields: { ...previous?.fields } }
  }

  function observe(id: string, key: string) {
    const fields = state.documents[id]!.fields
    const field = remote.get(id)?.get(key)
    if (field)
      fields[key] = { revision: field.revision, value: field.value }
    else
      delete fields[key]
  }

  const cards = new Set([...Object.keys(local), ...remote.keys()])
  cards.delete(general)
  const cardLocations = new Map<string, Set<string>>()
  for (const id of cards) {
    const keys = new Set([...Object.keys(local[id] ?? {}), ...(remote.get(id)?.keys() ?? [])])
    for (const key of keys) {
      const locations = cardLocations.get(key) ?? new Set<string>()
      locations.add(id)
      cardLocations.set(key, locations)
      const shared = remote.get(general)?.get(key)
      const sharedValue = shared?.value ?? local[general]?.[key]
      if (!sharedValue)
        continue

      const original = remote.get(id)?.get(key)
      const copies = [local[id]?.[key], original?.value, local[general]?.[key], shared?.value].map(memoryOf).filter(value => !!value)
      if (!copies.some(value => value.disabled))
        continue
      const moved = memoryOf(sharedValue)
      if (!moved)
        continue

      editDocument(id)
      editDocument(general)
      delete local[id]![key]
      const mergedIds = [...new Set(copies.flatMap(copy => copy.mergedIds ?? []))]
      local[general]![key] = { ...moved, disabled: true, ...(mergedIds.length && { mergedIds }) }
      observe(id, key)
      observe(general, key)
    }
  }

  let plan = reconcile({ ...input, state, local })
  const conflicts: ConflictCopy[] = []
  const members = new Set<string>()
  const shared = plan.upserts[general] ?? local[general]
  const current = remote.get(general)
  // The server can already own a merge that the offline device made in reverse order.
  const roots = new Set<string>()
  for (const [key, field] of current ?? []) {
    if (hasMembers(field.value))
      roots.add(key)
  }
  for (const [key, value] of Object.entries(local[general] ?? {})) {
    if (hasMembers(value))
      roots.add(key)
  }
  // The source itself can be absent on both devices. Its ID still connects their two merges.
  const owners = new Map<string, Set<string>>()
  for (const key of roots) {
    const copies = [current?.get(key)?.value, local[general]?.[key]]
    for (const copy of copies) {
      for (const source of memoryOf(copy)?.mergedIds ?? []) {
        const group = owners.get(source) ?? new Set<string>()
        group.add(key.slice(1))
        owners.set(source, group)
      }
    }
  }
  let waitingForCard = false
  for (const key of roots) {
    if (members.has(key) || plan.removals.includes(general))
      continue
    const winner = memoryOf(shared?.[key])
    if (!winner)
      continue
    const localValue = memoryOf(local[general]?.[key])
    const serverValue = memoryOf(current?.get(key)?.value)
    const ids = new Set([...winner.mergedIds ?? [], ...serverValue?.mergedIds ?? [], ...localValue?.mergedIds ?? []])
    if (!ids.size)
      continue

    let disabled = winner.disabled
    // Include all earlier members if two devices merged different groups offline.
    for (const id of ids) {
      for (const owner of owners.get(id) ?? [])
        ids.add(owner)
      const member = `/${id}`
      if (member === key || members.has(member))
        continue
      const values = [local[general]?.[member], current?.get(member)?.value]
      for (const card of cardLocations.get(member) ?? []) {
        const field = remote.get(card)?.get(member)
        values.push(local[card]?.[member], field?.value)
        editDocument(card)
        delete local[card]![member]
        observe(card, member)
        waitingForCard ||= !!field
      }
      const copies = values.map(memoryOf).filter(value => !!value)
      if (!copies.length)
        continue
      members.add(member)
      for (const copy of copies) {
        disabled ||= copy.disabled
        for (const source of copy.mergedIds ?? [])
          ids.add(source)
        conflicts.push({ documentId: general, fields: { [member]: copy } })
      }
      editDocument(general)
      delete local[general]![member]
      observe(general, member)
    }
    ids.delete(key.slice(1))
    // A new merge inherits each pause. A manual resume of an unchanged group still takes effect.
    if ([localValue, serverValue].some(value =>
      value?.disabled && (value.mergedIds?.length !== ids.size || value.mergedIds.some(id => !ids.has(id))))) {
      disabled = true
    }
    const merged = { ...winner, mergedIds: [...ids], ...(disabled && { disabled: true }) }
    if (!isEqual(merged, winner)) {
      if (localValue && !isEqual(localValue, winner)) {
        disabled ||= localValue.disabled
        conflicts.push({ documentId: general, fields: { [key]: localValue } })
      }
      editDocument(general)
      local[general]![key] = { ...merged, ...(disabled && { disabled: true }) }
      observe(general, key)
    }
  }
  if (conflicts.length || touched.has(general))
    plan = reconcile({ ...input, state, local })
  for (const id of touched) {
    if (!plan.removals.includes(id))
      plan.upserts[id] ??= local[id]!
  }
  // A document conflict also includes unrelated fields. A remote removal of an unchanged field still wins.
  for (const copy of plan.conflictCopies) {
    const base = state.documents[copy.documentId]?.fields
    copy.fields = Object.fromEntries(Object.entries(copy.fields).filter(([key, value]) => !isEqual(value, base?.[key]?.value)))
  }
  plan.conflictCopies.push(...conflicts)
  // The server accepts a member only after its old card releases it. The conflict history schedules another round.
  // Recheck the card after its versioned removal, including a concurrent edit or pause.
  if (waitingForCard)
    plan.pushes = plan.pushes.filter(push => push.documentId !== general)
  // Reject an oversized union before any member deletion reaches the server. Keep the device's original IDs.
  const oversized = Object.values(plan.upserts[general] ?? {}).some(value =>
    !!value && typeof value === 'object' && 'mergedIds' in value && Array.isArray(value.mergedIds) && value.mergedIds.length > MAX_MERGED_IDS)
  if (oversized) {
    plan.pushes = plan.pushes.filter(push => !touched.has(push.documentId))
    for (const id of touched) {
      if (id === general)
        continue
      delete plan.upserts[id]
      plan.removals = plan.removals.filter(removed => removed !== id)
      const previous = input.state.documents[id]
      if (previous)
        plan.state.documents[id] = previous
      else
        delete plan.state.documents[id]
    }
  }
  const generalPush = plan.pushes.find(push => push.documentId === general)
  if (generalPush) {
    // Large merges can span requests. Remove each member before the server accepts its new owner.
    generalPush.fields.sort((a, b) => Number(members.has(b.key)) - Number(members.has(a.key)))
  }
  return plan
}
