import type { Log } from '@guiiai/logg'
import type { Client as DiscordClient, Message } from 'discord.js'

import { LogLevelString, setGlobalHookPostLog } from '@guiiai/logg'
import { Events } from 'discord.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DiscordAdapter } from './airi-adapter'

const { send, discordClients } = vi.hoisted(() => ({
  send: vi.fn<(event: { type: string }) => boolean>(),
  discordClients: [] as DiscordClient[],
}))

vi.mock('@proj-airi/server-sdk', () => ({
  Client: class {
    send = send
    onEvent = vi.fn()
    close = vi.fn()
  },
}))

// The real client is an event emitter that stays offline until login. The mock only records the instance.
vi.mock('discord.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('discord.js')>()
  return {
    ...actual,
    Client: class extends actual.Client {
      constructor(options: ConstructorParameters<typeof actual.Client>[0]) {
        super(options)
        discordClients.push(this)
      }
    },
  }
})

const directMessage = {
  author: { bot: false, id: 'user-1', tag: 'speaker#0001', username: 'speaker' },
  channelId: 'channel-1',
  content: 'private message text',
  guild: null,
  guildId: null,
  member: null,
} as unknown as Message<true>

describe('discordAdapter message delivery', () => {
  let adapter: DiscordAdapter
  let warnings: { log: Log, output: string }[]

  beforeEach(() => {
    warnings = []
    setGlobalHookPostLog((log, output) => {
      if (log.level === LogLevelString.Warning)
        warnings.push({ log, output })
    })
    adapter = new DiscordAdapter({ discordToken: 'discord-secret', airiToken: 'airi-secret' })
  })

  afterEach(async () => {
    await adapter.stop()
    setGlobalHookPostLog(undefined)
    discordClients.length = 0
    send.mockReset()
  })

  // https://github.com/moeru-ai/airi/issues/2837
  //
  // ROOT CAUSE:
  //
  // If the AIRI client is disconnected, `send(...)` returns `false` and does not throw.
  // The adapter ignored the result, so the loss left no log line.
  // We fixed this by logging a warning when the result is `false`.
  it('issue #2837: warns when the AIRI client does not accept a Discord message', () => {
    send.mockReturnValue(false)

    discordClients[0].emit(Events.MessageCreate, directMessage)

    expect(send).toHaveBeenCalledTimes(1)
    expect(warnings).toHaveLength(1)
    expect(warnings[0].log.fields).toEqual({
      eventType: 'input:text',
      binding: 'discord:channel:channel-1',
    })
    expect(warnings[0].output).not.toContain('private message text')
    expect(warnings[0].output).not.toContain('discord-secret')
    expect(warnings[0].output).not.toContain('airi-secret')
  })

  it('does not warn when the AIRI client accepts a Discord message', () => {
    send.mockReturnValue(true)

    discordClients[0].emit(Events.MessageCreate, directMessage)

    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0].type).toBe('input:text')
    expect(warnings).toHaveLength(0)
  })
})
