import { describe, expect, it, vi } from 'vitest'

import { createConversationMemory, registerConversationMemory, retireConversation, retireConversationSources } from './native-memory'

const scope = { user: 'account', character: 'character', session: 'session' }
const key = JSON.stringify([scope.session, 'turn'])

describe('native conversation routing', () => {
  // https://github.com/moeru-ai/airi/pull/4015#discussion_r5106472680
  // ROOT CAUSE: Preparing a queued turn replaced the active stream's grant.
  // Wait for the previous send and its commit before asking for another grant.
  it('keeps the streaming grant until the first turn finishes and its write settles', async () => {
    const chat = createConversationMemory()
    const route = vi.fn(async (_scope: typeof scope, _signal: AbortSignal, user: string) => user)
    const committed = vi.fn(async () => true)
    registerConversationMemory({ route, committed })
    await chat.begin(key, scope, 'turn')
    const next = JSON.stringify([scope.session, 'next'])
    const queued = chat.begin(next, scope, 'next')
    expect(route).toHaveBeenCalledOnce()
    const write = Promise.withResolvers<void>()
    chat.committed(scope.session, 'turn', 'reply', [
      { role: 'user', id: 'turn', content: 'First', createdAt: 100 },
      { role: 'assistant', id: 'reply', content: 'OK', createdAt: 101, completedAt: 102, slices: [], tool_results: [] },
    ], () => write.promise)
    chat.finish(key)
    await Promise.resolve()
    expect(route).toHaveBeenCalledOnce()
    write.resolve()
    await queued
    expect(committed).toHaveBeenCalledWith('turn', 'turn', 'reply')
    expect(route.mock.calls.map(call => call[2])).toEqual(['turn', 'next'])
    expect(chat.toolGuard(scope.session, 'next')).toBeDefined()
    chat.finish(next)
  })

  it('skips cancelled turns without letting a later route jump the queue', async () => {
    const chat = createConversationMemory()
    const route = vi.fn(async () => 'grant')
    registerConversationMemory({ route, committed: vi.fn() })
    await chat.begin(key, scope, 'turn')
    const cancellation = new AbortController()
    const cancelled = chat.begin('second', scope, 'second', cancellation.signal)
    cancellation.abort()
    await cancelled
    chat.finish('second')
    const last = chat.begin('third', scope, 'third')
    expect(route).toHaveBeenCalledOnce()
    chat.finish(key)
    await last
    expect(route).toHaveBeenCalledTimes(2)
    const stale = chat.begin('fourth', scope, 'fourth')
    await chat.invalidate(scope.session)
    await stale
    expect(route).toHaveBeenCalledTimes(2)
    expect(chat.claimed(scope.session)).toBe(false)
  })

  it('drains a failed save without announcing the turn or blocking another session', async () => {
    const chat = createConversationMemory()
    const route = vi.fn(async () => 'grant')
    const committed = vi.fn(async () => true)
    registerConversationMemory({ route, committed })
    await chat.begin(key, scope, 'turn')
    const write = Promise.withResolvers<void>()
    chat.committed(scope.session, 'turn', 'reply', [
      { role: 'user', id: 'turn', content: 'First', createdAt: 100 },
      { role: 'assistant', id: 'reply', content: 'OK', createdAt: 101, completedAt: 102, slices: [], tool_results: [] },
    ], () => write.promise)
    chat.finish(key)
    const next = chat.begin('next', scope, 'next')
    await chat.begin('other', { ...scope, session: 'other' }, 'other')
    expect(route).toHaveBeenCalledTimes(2)
    write.reject(new Error('Write failed'))
    await next
    expect(committed).not.toHaveBeenCalled()
    expect(route).toHaveBeenCalledTimes(3)
    chat.finish('next')
    chat.finish('other')
  })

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
