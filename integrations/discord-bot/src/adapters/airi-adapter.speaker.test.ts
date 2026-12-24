import { Events } from 'discord.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { DiscordAdapter } from './airi-adapter'

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, (message: unknown) => Promise<void>>(),
  send: vi.fn(),
}))

vi.mock('discord.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('discord.js')>()
  return {
    ...actual,
    Client: class {
      user = { id: '100000000000000001' }
      on = (type: string, listener: (message: unknown) => Promise<void>) => mocks.listeners.set(type, listener)
      once = vi.fn()
    },
  }
})

vi.mock('@proj-airi/server-sdk', () => ({
  Client: class {
    onEvent = vi.fn()
    send = mocks.send
  },
}))

vi.mock('../bots/discord/commands', () => ({
  VoiceManager: class {},
}))

describe('discordAdapter typed messages', () => {
  /** Returns the data of the event that a typed message sends to AIRI. */
  async function type(message: object) {
    const adapter = new DiscordAdapter({})
    expect(adapter).toBeDefined()

    await mocks.listeners.get(Events.MessageCreate)?.({
      author: { bot: false, id: 'user-1', tag: 'alice', username: 'alice' },
      channelId: 'channel-1',
      mentions: { has: () => true },
      ...message,
    })

    expect(mocks.send).toHaveBeenCalledTimes(1)
    return mocks.send.mock.calls[0]?.[0].data
  }

  beforeEach(() => {
    mocks.send.mockReset()
  })

  it('names the author and the server of a mention', async () => {
    const data = await type({
      content: '<@100000000000000001> Hello there.',
      guild: { name: 'Example' },
      guildId: 'guild-1',
      member: { displayName: 'Alice', nickname: 'Alice' },
    })

    expect(data.text).toBe('Hello there.')
    expect(data.overrides).toEqual({
      messagePrefix: '(From Discord user Alice on server \'Example\'): ',
      binding: 'discord:channel:channel-1',
    })
  })

  it('names the author of a direct message', async () => {
    const data = await type({ content: 'Hello there.', guild: null, guildId: null, member: null })

    expect(data.overrides.messagePrefix).toBe('(From Discord user alice in Direct Message): ')
  })
})
