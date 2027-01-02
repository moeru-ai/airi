import type { BaseGuildVoiceChannel, CacheType, ChatInputCommandInteraction, GuildMember } from 'discord.js'

import { PassThrough } from 'node:stream'

import { entersState, getVoiceConnections, joinVoiceChannel } from '@discordjs/voice'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { VoiceManager } from './summon'

vi.mock('@discordjs/voice', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@discordjs/voice')>()
  return { ...actual, entersState: vi.fn(), getVoiceConnections: vi.fn(), joinVoiceChannel: vi.fn() }
})

vi.mock('../../../pipelines/tts', () => ({
  openaiTranscribe: vi.fn(),
}))

describe('voiceManager /summon', () => {
  const connection = {
    state: { status: 'signalling' },
    on: vi.fn(),
    destroy: vi.fn(),
    receiver: { speaking: { on: vi.fn() } },
  }
  const channel = {
    id: 'channel-1',
    name: 'General',
    guildId: 'guild-1',
    guild: { id: 'guild-1', members: { me: null } },
  } as unknown as BaseGuildVoiceChannel

  function summonFrom(voiceChannel: BaseGuildVoiceChannel | null, deferError?: Error) {
    const interaction = {
      deferred: false,
      member: { voice: { channel: voiceChannel } },
      reply: vi.fn(),
      deferReply: vi.fn(async () => {
        if (deferError)
          throw deferError
        interaction.deferred = true
      }),
      editReply: vi.fn(async (_content: string) => {}),
    }
    const manager = new VoiceManager({ user: { id: 'bot-1' } } as never, {} as never)
    const handled = manager.handleJoinChannelCommand(interaction as unknown as ChatInputCommandInteraction<CacheType>)
    return { interaction, handled }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getVoiceConnections).mockReturnValue(new Map() as never)
    vi.mocked(joinVoiceChannel).mockReturnValue(connection as never)
    vi.mocked(entersState).mockResolvedValue(connection as never)
  })

  // ROOT CAUSE:
  //
  // Discord shows "The application did not respond" when a command has no response after 3 seconds.
  // The command replied only after the voice connection was up, so a slow join missed that limit.
  //
  // We fixed this by a deferred reply before the join. The result edits that reply.
  it('acknowledges the command while the voice connection is still pending', async () => {
    const pending = Promise.withResolvers<never>()
    vi.mocked(entersState).mockReturnValue(pending.promise)

    const { interaction, handled } = summonFrom(channel)
    await vi.waitFor(() => expect(joinVoiceChannel).toHaveBeenCalledTimes(1))

    expect(interaction.deferReply).toHaveBeenCalledTimes(1)
    expect(interaction.editReply).not.toHaveBeenCalled()

    pending.resolve(connection as never)
    await handled

    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith('Joined: General.')
    expect(interaction.reply).not.toHaveBeenCalled()
  })

  it('asks the member to join a voice channel first', async () => {
    const { interaction, handled } = summonFrom(null)
    await handled

    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith('Please join a voice channel first.')
    expect(joinVoiceChannel).not.toHaveBeenCalled()
  })

  // ROOT CAUSE:
  //
  // A failed join was only logged, so the command stayed without a response.
  //
  // We fixed this by an edit of the deferred reply with the reason.
  it('tells the member why the join failed', async () => {
    vi.mocked(entersState).mockRejectedValue(new Error('The operation was aborted'))

    const { interaction, handled } = summonFrom(channel)
    await handled

    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith('Could not join: The operation was aborted')
    expect(connection.destroy).toHaveBeenCalledTimes(1)
  })

  it('does not edit a reply that Discord did not accept', async () => {
    const { interaction, handled } = summonFrom(channel, new Error('Unknown interaction'))
    await handled

    expect(interaction.editReply).not.toHaveBeenCalled()
    expect(joinVoiceChannel).not.toHaveBeenCalled()
  })
})

describe('voiceManager speech bursts', () => {
  it('subscribes to a member once across repeated speech bursts', async () => {
    // The real receiver returns the same stream for a user that is already subscribed.
    const receiveStream = new PassThrough()
    const subscribe = vi.fn(() => receiveStream)
    const connection = {
      joinConfig: { guildId: 'guild-1' },
      receiver: { subscribe },
    }
    vi.mocked(getVoiceConnections).mockReturnValue(new Map([['channel-1', connection]]) as never)

    const member = {
      id: 'user-1',
      displayName: 'Speaker',
      guild: { id: 'guild-1' },
      user: { bot: false },
    } as unknown as GuildMember
    const channel = {
      id: 'channel-1',
      members: new Map([['user-1', member]]),
    } as unknown as BaseGuildVoiceChannel

    const manager = new VoiceManager({ user: { id: 'bot-1' } } as never, {} as never)
    const onSpeakingStart = manager.handleAudioReceiveStreamStart(channel)

    await onSpeakingStart('user-1')
    await onSpeakingStart('user-1')

    expect(subscribe).toHaveBeenCalledTimes(1)
  })

  it('subscribes to a member again when they speak in another guild', async () => {
    const streamA = new PassThrough()
    const streamB = new PassThrough()
    const subscribeA = vi.fn(() => streamA)
    const subscribeB = vi.fn(() => streamB)
    const connectionA = { joinConfig: { guildId: 'guild-1' }, receiver: { subscribe: subscribeA } }
    const connectionB = { joinConfig: { guildId: 'guild-2' }, receiver: { subscribe: subscribeB } }
    vi.mocked(getVoiceConnections).mockReturnValue(new Map([
      ['channel-1', connectionA],
      ['channel-2', connectionB],
    ]) as never)

    const memberIn = (guildId: string) => ({
      id: 'user-1',
      displayName: 'Speaker',
      guild: { id: guildId },
      user: { bot: false },
    }) as unknown as GuildMember
    const channelIn = (channelId: string, guildMember: GuildMember) => ({
      id: channelId,
      members: new Map([['user-1', guildMember]]),
    }) as unknown as BaseGuildVoiceChannel

    const manager = new VoiceManager({ user: { id: 'bot-1' } } as never, {} as never)
    await manager.handleAudioReceiveStreamStart(channelIn('channel-1', memberIn('guild-1')))('user-1')
    await manager.handleAudioReceiveStreamStart(channelIn('channel-2', memberIn('guild-2')))('user-1')

    expect(subscribeA).toHaveBeenCalledTimes(1)
    expect(subscribeB).toHaveBeenCalledTimes(1)
  })
})
