import type { createContext } from '@moeru/eventa'

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'

import { electronVoiceHostChatSessionChanged } from '../../shared/eventa'
import { useShownChatSession } from './use-shown-chat-session'

const mocks = vi.hoisted(() => ({
  context: undefined as ReturnType<typeof createContext> | undefined,
  read: vi.fn<() => Promise<string>>(),
}))

// NOTICE:
// The Electron main process tracks the chat windows. The doubles answer for it: an in-memory Eventa context carries the
// changes, and the invoke returns the first session.
// Removal condition: browser tests running inside an Electron renderer.
vi.mock('@proj-airi/electron-vueuse', async () => {
  const { createContext } = await import('@moeru/eventa')
  mocks.context = createContext()
  return { getElectronEventaContext: () => mocks.context, useElectronEventaInvoke: () => mocks.read }
})

beforeEach(() => {
  mocks.read.mockReset().mockResolvedValue('')
})

function mount() {
  const scope = effectScope()
  return { scope, sessionId: scope.run(() => useShownChatSession())! }
}

describe('useShownChatSession', () => {
  it('starts with the chat that was visible before the page loaded', async () => {
    mocks.read.mockResolvedValue('alice')
    const { sessionId } = mount()

    await vi.waitFor(() => expect(sessionId.value).toBe('alice'))
  })

  it('follows the visible chat, and has no session while no chat shows', () => {
    const { sessionId } = mount()

    mocks.context!.emit(electronVoiceHostChatSessionChanged, 'bob')
    expect(sessionId.value).toBe('bob')
    mocks.context!.emit(electronVoiceHostChatSessionChanged, '')
    expect(sessionId.value).toBeUndefined()
  })

  it('keeps a change that arrives before the first answer', async () => {
    const answer = Promise.withResolvers<string>()
    mocks.read.mockReturnValue(answer.promise)
    const { sessionId } = mount()

    mocks.context!.emit(electronVoiceHostChatSessionChanged, 'bob')
    answer.resolve('alice')
    await answer.promise
    await Promise.resolve()

    expect(sessionId.value).toBe('bob')
  })

  it('stops following when its scope ends', () => {
    const { scope, sessionId } = mount()

    scope.stop()
    mocks.context!.emit(electronVoiceHostChatSessionChanged, 'bob')

    expect(sessionId.value).toBeUndefined()
  })
})
