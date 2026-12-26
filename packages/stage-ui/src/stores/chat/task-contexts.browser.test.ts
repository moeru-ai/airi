import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { effectScope } from 'vue'

import { createTaskContexts, TASK_CONTEXT_STORAGE_PREFIX } from './task-contexts'

const fixture = { sessionId: 'public-fixture', actor: 'local/fixture', createdAt: 1, generation: 0 }
const storageKey = TASK_CONTEXT_STORAGE_PREFIX + JSON.stringify([fixture.actor, fixture.sessionId, fixture.createdAt])

function setup() {
  const scope = effectScope()
  onTestFinished(() => scope.stop())
  return scope.run(() => createTaskContexts({
    activeSession: () => fixture.sessionId,
    binding: () => fixture,
    messages: () => [],
    readMarker: async () => undefined,
    writeMarker: async () => {},
  }))!
}

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.removeItem(storageKey)
})

// https://github.com/moeru-ai/airi/pull/3853#discussion_r4959201229
// ROOT CAUSE:
//
// A partial window fixture could not exercise Web Locks, storage events or native storage.
// These cases now run in the browser, restricting the denial to one read key.
describe('optional task context storage', () => {
  it('leaves ordinary sends available when the browser denies storage', () => {
    // Deny only this key. Leave window, storage events and all other reads intact.
    const read = Storage.prototype.getItem
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
      if (this === localStorage && key === storageKey)
        throw new DOMException('Blocked by the browser', 'SecurityError')
      return read.call(this, key)
    })
    const contexts = setup()
    expect(contexts.isEnabled(fixture.sessionId)).toBe(false)
    expect(contexts.capture(fixture.sessionId)).toBeUndefined()
    expect(contexts.state.value.available).toBe(false)
  })

  it('does not silently send mixed history when known enabled storage disappears', async () => {
    const contexts = setup()
    await contexts.enable(fixture.sessionId)
    expect(contexts.capture(fixture.sessionId)).toBeDefined()
    expect(contexts.state.value.error).toBeUndefined()
    localStorage.removeItem(storageKey)
    window.dispatchEvent(new StorageEvent('storage', { key: storageKey, storageArea: localStorage }))
    expect(contexts.state.value.error).toBeTruthy()
    expect(() => contexts.capture(fixture.sessionId)).toThrow(/lost its local state/)
  })

  it('does not fall back to ordinary chat for a corrupt stored record', () => {
    localStorage.setItem(storageKey, '{not-json')
    const contexts = setup()
    expect(() => contexts.capture(fixture.sessionId)).toThrow()
  })

  it('rejects unknown fields, unsupported roles and malformed exact source hashes', async () => {
    const contexts = setup()
    await contexts.enable(fixture.sessionId)
    const taskId = await contexts.create(fixture.sessionId, 'Fixture')
    const state = JSON.parse(localStorage.getItem(storageKey)!)
    for (const invalid of [
      { ...state, unexpected: true },
      { ...state, members: [{ id: 'row', taskId, role: 'system' }] },
      { ...state, tasks: [{ ...state.tasks[0], exactEvidence: [{ key: 'key', source: { id: 'row', sha256: 'not a digest' } }] }] },
    ]) {
      localStorage.setItem(storageKey, JSON.stringify(invalid))
      expect(() => contexts.capture(fixture.sessionId)).toThrow()
    }
  })
})
