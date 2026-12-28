import { describe, expect, it, vi } from 'vitest'

import { createConversationMemory, registerConversationMemory } from './native-memory'

const scope = { user: 'account', character: 'character', session: 'session' }
const key = JSON.stringify([scope.session, 'turn'])

describe('native conversation routing', () => {
  it('leaves an ordinary session on the account path without a local selection', async () => {
    const chat = createConversationMemory()
    registerConversationMemory({ route: async () => undefined, committed: vi.fn() })
    await chat.begin(key, scope, 'turn')
    expect(chat.claimed(scope.session)).toBe(false)
  })

  it('keeps content in the session owner and reports only correlated identifiers once', async () => {
    const chat = createConversationMemory()
    const committed = vi.fn(async () => true)
    registerConversationMemory({ route: async () => 'generation', committed })
    await chat.begin(key, scope, 'turn')
    expect(chat.claimed(scope.session)).toBe(true)
    expect(chat.claimed('different')).toBe(false)
    for (let index = 0; index < 2; index++) {
      chat.committed(scope.session, 'turn', 'reply', [
        { role: 'user', id: 'turn', content: 'A synthetic fact', createdAt: 100 },
        { role: 'assistant', id: 'reply', content: 'OK', createdAt: 101, completedAt: 102, slices: [], tool_results: [] },
      ])
    }
    expect(committed.mock.calls).toEqual([['generation', 'turn', 'reply']])
    chat.finish(key)
    expect(chat.claimed(scope.session)).toBe(false)
  })

  it('does not revive a completed request on late route approval', async () => {
    const chat = createConversationMemory()
    const gate = Promise.withResolvers<string>()
    registerConversationMemory({ route: () => gate.promise, committed: vi.fn() })
    const pending = chat.begin(key, scope, 'turn')
    chat.finish(key)
    gate.resolve('late')
    await pending
    expect(chat.claimed(scope.session)).toBe(false)
  })

  it('withholds both sources on an uncertain route until the turn ends', async () => {
    const chat = createConversationMemory()
    registerConversationMemory({ route: async () => {
      throw new Error('offline')
    }, committed: vi.fn() })
    await chat.begin(key, scope, 'turn')
    expect(chat.claimed(scope.session)).toBe(true)
    chat.finish(key)
    expect(chat.claimed(scope.session)).toBe(false)
  })
})
