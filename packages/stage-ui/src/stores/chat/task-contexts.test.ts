import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'

import { createTaskContexts } from './task-contexts'

const fixture = { sessionId: 'public-fixture', actor: 'local/fixture', createdAt: 1, generation: 0 }

function setup() {
  const scope = effectScope()
  const contexts = scope.run(() => createTaskContexts({
    activeSession: () => fixture.sessionId,
    binding: () => fixture,
    messages: () => [],
    readMarker: async () => undefined,
    writeMarker: async () => {},
  }))!
  return { scope, contexts }
}

function fakeStorage(read: () => string | null) {
  vi.stubGlobal('window', {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    get localStorage() {
      return { getItem: read }
    },
  })
}

afterEach(() => vi.unstubAllGlobals())

describe('optional task context storage', () => {
  it('leaves ordinary sends available when the browser denies storage', () => {
    fakeStorage(() => {
      throw new DOMException('Blocked by the browser', 'SecurityError')
    })
    const { scope, contexts } = setup()
    try {
      expect(contexts.isEnabled(fixture.sessionId)).toBe(false)
      expect(contexts.capture(fixture.sessionId)).toBeUndefined()
    }
    finally {
      scope.stop()
    }
  })

  it('does not silently send mixed history when known enabled storage disappears', () => {
    let raw: string | null = JSON.stringify({ version: 1, enabled: true, incarnation: 'i', selectionEpoch: 'e', tasks: [], members: [] })
    fakeStorage(() => raw)
    const { scope, contexts } = setup()
    try {
      expect(contexts.capture(fixture.sessionId)).toBeDefined()
      raw = null
      expect(() => contexts.capture(fixture.sessionId)).toThrow(/lost its local state/)
    }
    finally {
      scope.stop()
    }
  })

  it('does not fall back to ordinary chat for a corrupt stored record', () => {
    fakeStorage(() => '{not-json')
    const { scope, contexts } = setup()
    try {
      expect(() => contexts.capture(fixture.sessionId)).toThrow()
    }
    finally {
      scope.stop()
    }
  })
})
