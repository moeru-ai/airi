import type { ChatSessionMeta } from '../../types/chat-session'

import { expect, it } from 'vitest'

import { storage } from '../storage'
import { chatSessionsRepo } from './chat-sessions.repo'

const sidecarState = JSON.stringify({
  version: 1,
  enabled: true,
  incarnation: 'fixture-incarnation',
  selectionEpoch: 'fixture-selection',
  selectedId: 'fixture-task',
  tasks: [{ id: 'fixture-task', label: 'Fixture task', handoff: 'Keep the fixture local.' }],
  members: [],
})

function sessionFixture() {
  const sessionId = crypto.randomUUID()
  const meta: ChatSessionMeta = { sessionId, userId: 'local', characterId: 'fixture-character', createdAt: 1, updatedAt: 1 }
  const sidecars = new Set<string>()

  // Use the persisted format so the regression can run before the shared key is extracted.
  function key(owner: ChatSessionMeta) {
    return `airi.experimental.task-context.v1:${JSON.stringify([JSON.stringify([owner.userId, owner.characterId]), owner.sessionId, owner.createdAt])}`
  }

  function putSidecar(owner: ChatSessionMeta) {
    const id = key(owner)
    localStorage.setItem(id, sidecarState)
    sidecars.add(id)
    return id
  }

  async function save() {
    await chatSessionsRepo.saveSession(sessionId, { meta, messages: [] })
  }

  async function clean() {
    for (const id of sidecars)
      localStorage.removeItem(id)
    await storage.removeItem(`local:chat/task-scope/${sessionId}`)
    await storage.removeItem(`local:chat/sessions/${sessionId}`)
  }

  return { sessionId, meta, save, clean, putSidecar }
}

// https://github.com/moeru-ai/airi/pull/3853#discussion_r4962611515
// ROOT CAUSE:
//
// Deleting the session discarded the IndexedDB marker without removing its localStorage sidecar.
// Delete the exact key that the stored session owns before removing the marker.
it('deletes only the task sidecar bound to the stored session for PR #3853', async () => {
  const fixture = sessionFixture()
  const { sessionId, meta } = fixture
  try {
    await fixture.save()
    const key = fixture.putSidecar(meta)
    const otherKeys = [
      fixture.putSidecar({ ...meta, userId: 'fixture-account' }),
      fixture.putSidecar({ ...meta, characterId: 'other-fixture-character' }),
      fixture.putSidecar({ ...meta, createdAt: 2 }),
    ]
    const marker = { version: 1 as const, key, incarnation: 'fixture-incarnation', enabled: true }
    await chatSessionsRepo.saveTaskScope(sessionId, marker)

    await chatSessionsRepo.deleteSession(sessionId, meta)

    expect(localStorage.getItem(key)).toBeNull()
    expect(await chatSessionsRepo.getTaskScope(sessionId)).toBeNull()
    expect(await chatSessionsRepo.getSession(sessionId)).toBeNull()
    for (const otherKey of otherKeys)
      expect(localStorage.getItem(otherKey)).toBe(sidecarState)
  }
  finally {
    await fixture.clean()
  }
})

it('keeps the session and sidecar when the same ID belongs to a different owner', async () => {
  const fixture = sessionFixture()
  const { sessionId, meta } = fixture
  try {
    await fixture.save()
    const key = fixture.putSidecar(meta)
    const marker = { version: 1 as const, key, incarnation: 'fixture-incarnation', enabled: true }
    await chatSessionsRepo.saveTaskScope(sessionId, marker)

    await expect(chatSessionsRepo.deleteSession(sessionId, { ...meta, userId: 'another-fixture-account' })).rejects.toThrow()
    await expect(chatSessionsRepo.deleteSession(sessionId, { ...meta, characterId: 'another-fixture-character' })).rejects.toThrow()

    expect(localStorage.getItem(key)).toBe(sidecarState)
    expect(await chatSessionsRepo.getTaskScope(sessionId)).toEqual(marker)
    expect((await chatSessionsRepo.getSession(sessionId))?.meta).toEqual(meta)
  }
  finally {
    await fixture.clean()
  }
})

it('does not follow a marker that names another working set', async () => {
  const fixture = sessionFixture()
  const { sessionId, meta } = fixture
  try {
    await fixture.save()
    const key = fixture.putSidecar(meta)
    const otherKey = fixture.putSidecar({ ...meta, characterId: 'another-fixture-character' })
    const marker = { version: 1 as const, key: otherKey, incarnation: 'fixture-incarnation', enabled: true }
    await chatSessionsRepo.saveTaskScope(sessionId, marker)

    await expect(chatSessionsRepo.deleteSession(sessionId, meta)).rejects.toThrow()

    expect(localStorage.getItem(key)).toBe(sidecarState)
    expect(localStorage.getItem(otherKey)).toBe(sidecarState)
    expect(await chatSessionsRepo.getTaskScope(sessionId)).toEqual(marker)
    expect((await chatSessionsRepo.getSession(sessionId))?.meta).toEqual(meta)
  }
  finally {
    await fixture.clean()
  }
})

it('removes the exact sidecar of an owned conversation that has no marker', async () => {
  const fixture = sessionFixture()
  const { sessionId, meta } = fixture
  try {
    await fixture.save()
    const key = fixture.putSidecar(meta)
    const otherKey = fixture.putSidecar({ ...meta, createdAt: 2 })

    await chatSessionsRepo.deleteSession(sessionId, meta)

    expect(localStorage.getItem(key)).toBeNull()
    expect(localStorage.getItem(otherKey)).toBe(sidecarState)
    expect(await chatSessionsRepo.getSession(sessionId)).toBeNull()
  }
  finally {
    await fixture.clean()
  }
})

it('keeps the sidecar and marker if the indexed chat does not exist', async () => {
  const fixture = sessionFixture()
  const { sessionId, meta } = fixture
  try {
    const key = fixture.putSidecar(meta)
    const marker = { version: 1 as const, key, incarnation: 'fixture-incarnation', enabled: true }
    await chatSessionsRepo.saveTaskScope(sessionId, marker)

    await chatSessionsRepo.deleteSession(sessionId, meta)

    expect(localStorage.getItem(key)).toBe(sidecarState)
    expect(await chatSessionsRepo.getTaskScope(sessionId)).toEqual(marker)
  }
  finally {
    await fixture.clean()
  }
})

it('deletes an ordinary session without requiring local task storage', async () => {
  const fixture = sessionFixture()
  const { sessionId, meta } = fixture
  try {
    await fixture.save()

    await chatSessionsRepo.deleteSession(sessionId, meta)

    expect(await chatSessionsRepo.getSession(sessionId)).toBeNull()
  }
  finally {
    await fixture.clean()
  }
})
