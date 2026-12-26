import type { ChatHookRegistry } from './hooks'

import { describe, expect, it, vi } from 'vitest'

import { Emotion } from '../../constants/emotions'
import { registerAffectHooks } from './affect-hooks'

const DAY_ONE = new Date(2026, 0, 10, 12, 0, 0).getTime()

function createHooks() {
  let listener: Parameters<ChatHookRegistry['onAssistantMessage']>[0] | undefined
  const hooks: Pick<ChatHookRegistry, 'onAssistantMessage'> = {
    onAssistantMessage: (callback) => {
      listener = callback
      return () => {}
    },
  }
  return { hooks, listener: () => listener }
}

describe('registerAffectHooks', () => {
  it('records all ACT emotions of one reply as one observation', async () => {
    const { hooks, listener } = createHooks()
    const observe = vi.fn()
    registerAffectHooks(hooks, { observe, personaOf: () => 'airi', now: () => DAY_ONE })

    await listener()?.({} as never, 'Hello <|ACT {"emotion":"happy"}|> then <|ACT {"emotion":"sad"}|>.', { sessionId: 'session-1' } as never)

    expect(observe).toHaveBeenCalledOnce()
    expect(observe).toHaveBeenCalledWith('airi', [
      { name: Emotion.Happy, intensity: 1 },
      { name: Emotion.Sad, intensity: 1 },
    ], DAY_ONE)
  })

  it('ignores a reply without ACT emotions', async () => {
    const { hooks, listener } = createHooks()
    const observe = vi.fn()
    registerAffectHooks(hooks, { observe, personaOf: () => 'airi', now: () => DAY_ONE })

    await listener()?.({} as never, 'Hello there.', { sessionId: 'session-1' } as never)

    expect(observe).not.toHaveBeenCalled()
  })
})
