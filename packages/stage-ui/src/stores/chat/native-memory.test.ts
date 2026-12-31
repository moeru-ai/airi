import { describe, expect, it, vi } from 'vitest'

import { createConversationMemory, registerConversationMemory, retireConversation, retireConversationSources } from './native-memory'

const scope = { user: 'account', character: 'character', session: 'session' }
const key = JSON.stringify([scope.session, 'turn'])

describe('native conversation routing', () => {
  it('allows cold startup beyond 100 ms and discards a cancelled response', async () => {
    const chat = createConversationMemory()
    const cancellation = new AbortController()
    const result = Promise.withResolvers<string>()
    const route = vi.fn((_scope: typeof scope, _signal: AbortSignal) => result.promise)
    registerConversationMemory({ route, committed: vi.fn() })
    const first = chat.begin(key, scope, 'turn', cancellation.signal)
    const signal = route.mock.calls[0][1]
    await new Promise(resolve => setTimeout(resolve, 125))
    expect(signal.aborted).toBe(false)
    cancellation.abort()
    expect(signal.aborted).toBe(true)
    result.resolve('late')
    await first
    expect(chat.toolGuard(scope.session, 'turn')).toBeUndefined()
    expect(chat.claimed(scope.session)).toBe(true)
  })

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

  it('only announces a durable turn after the repository confirms the write', async () => {
    const chat = createConversationMemory()
    const committed = vi.fn(async () => true)
    registerConversationMemory({ route: async () => 'generation', committed })
    const messages = [
      { role: 'user', id: 'turn', content: 'I prefer tea.', createdAt: 100 },
      { role: 'assistant', id: 'reply', content: 'OK', createdAt: 101, completedAt: 102, slices: [], tool_results: [] },
    ] satisfies Parameters<typeof chat.committed>[3]
    const write = Promise.withResolvers<void>()
    await chat.begin(key, scope, 'turn')
    chat.committed(scope.session, 'turn', 'reply', messages, () => write.promise)
    expect(committed).not.toHaveBeenCalled()
    write.resolve()
    await write.promise
    expect(committed.mock.calls).toEqual([['generation', 'turn', 'reply']])

    const failed = Promise.withResolvers<void>()
    await chat.begin(key, scope, 'turn')
    chat.committed(scope.session, 'turn', 'reply', messages, () => failed.promise)
    failed.reject(new Error('Write failed'))
    await expect(failed.promise).rejects.toThrow('Write failed')
    expect(committed).toHaveBeenCalledTimes(1)
  })

  it('retires removed messages in bounded batches and marks the whole deleted session separately', async () => {
    const retire = vi.fn(async () => {})
    registerConversationMemory({ route: async () => undefined, committed: vi.fn(), retire })
    const meta = { sessionId: scope.session, userId: scope.user, characterId: scope.character, title: '', createdAt: 1, updatedAt: 2 }
    const messages = Array.from({ length: 65 }, (_, index) => ({
      role: 'user' as const,
      id: `turn-${index}`,
      content: 'Test',
      createdAt: index,
    }))
    await retireConversationSources(meta, messages)
    await retireConversation(meta, scope.session)
    expect(retire.mock.calls).toEqual([
      [scope, messages.slice(0, 64).map(message => message.id)],
      [scope, ['turn-64']],
      [scope, [], true],
    ])
  })

  it('checks each tool only after a quote and rejects late calls after a switch', async () => {
    const chat = createConversationMemory()
    const approveTool = vi.fn(async () => true)
    registerConversationMemory({
      route: async () => 'generation',
      committed: vi.fn(),
      approveTool,
      async deliver(_generation, _user, _text, _request, _selection, shared) {
        shared()
        return new Response()
      },
    })
    await chat.begin(key, scope, 'turn')
    const guard = chat.toolGuard(scope.session, 'turn')!
    expect(await guard('lookup', {})).toBe(true)
    expect(approveTool).not.toHaveBeenCalled()
    const base = 'https://example.com/lab/'
    const send = chat.delivery(scope.session, 'turn', 'question', { provider: 'configured', base, model: 'test', protocol: 'chat' })!
    await send(new Request(base))
    expect(await guard('lookup', {})).toBe(true)
    expect(approveTool).toHaveBeenCalledWith('generation', 'lookup', {})
    approveTool.mockResolvedValue(false)
    expect(await guard('update', {})).toBe(false)
    await chat.invalidate(scope.session)
    expect(await guard('late', {})).toBe(false)
    expect(approveTool).toHaveBeenCalledTimes(2)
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
