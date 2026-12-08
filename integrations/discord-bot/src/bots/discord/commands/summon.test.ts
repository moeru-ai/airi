import type { BaseGuildVoiceChannel, GuildMember } from 'discord.js'

import { PassThrough } from 'node:stream'

import { getVoiceConnections } from '@discordjs/voice'
import { describe, expect, it, vi } from 'vitest'

import { VoiceManager } from './summon'

vi.mock('@discordjs/voice', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@discordjs/voice')>()
  return { ...actual, getVoiceConnections: vi.fn() }
})

vi.mock('../../../pipelines/tts', () => ({
  openaiTranscribe: vi.fn(),
}))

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
})
