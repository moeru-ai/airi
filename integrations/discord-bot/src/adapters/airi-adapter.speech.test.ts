import { beforeEach, describe, expect, it, vi } from 'vitest'

import { DiscordAdapter } from './airi-adapter'

const mocks = vi.hoisted(() => ({
  fetchChannel: vi.fn(),
  listeners: new Map<string, (event: unknown) => Promise<void>>(),
  sendText: vi.fn(),
  speak: vi.fn(),
}))

vi.mock('discord.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('discord.js')>()
  return {
    ...actual,
    Client: class {
      channels = { fetch: mocks.fetchChannel }
      on = vi.fn()
      once = vi.fn()
    },
  }
})

vi.mock('@proj-airi/server-sdk', () => ({
  Client: class {
    onEvent = (type: string, listener: (event: unknown) => Promise<void>) => mocks.listeners.set(type, listener)
  },
}))

vi.mock('../bots/discord/commands', () => ({
  VoiceManager: class {
    speak = mocks.speak
  },
}))

describe('discordAdapter replies', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.fetchChannel.mockResolvedValue({ isTextBased: () => true, send: mocks.sendText })
  })

  it('speaks a reply and sends its text to the same channel', async () => {
    const adapter = new DiscordAdapter({})
    expect(adapter).toBeDefined()

    await mocks.listeners.get('output:gen-ai:chat:message')?.({
      data: {
        'message': { content: 'Hello there.' },
        'gen-ai:chat': { input: { data: { discord: { channelId: 'channel-1' } } } },
      },
    })

    expect(mocks.speak).toHaveBeenCalledExactlyOnceWith('channel-1', 'Hello there.')
    expect(mocks.fetchChannel).toHaveBeenCalledExactlyOnceWith('channel-1')
    expect(mocks.sendText).toHaveBeenCalledExactlyOnceWith('Hello there.')
  })
})
