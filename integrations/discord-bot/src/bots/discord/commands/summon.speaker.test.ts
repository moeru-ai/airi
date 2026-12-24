import type { BaseGuildVoiceChannel } from 'discord.js'

import { Buffer } from 'node:buffer'
import { PassThrough } from 'node:stream'

import { getVoiceConnections } from '@discordjs/voice'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { VoiceManager } from './summon'

vi.mock('@discordjs/voice', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@discordjs/voice')>()
  return { ...actual, getVoiceConnections: vi.fn() }
})

vi.mock('../../../pipelines/tts', () => ({
  openaiTranscribe: vi.fn(async () => 'Hello there.'),
}))

describe('voiceManager speakers', () => {
  /** A complete Opus packet that decodes to 20 ms of silence. The transcription is mocked, so the sound is not important. */
  const opusPacket = Buffer.from([0xF8, 0xFF, 0xFE])
  const guild = { id: 'guild-1', name: 'Example' }

  function memberNamed(id: string, displayName: string | undefined, memberGuild: { id: string, name?: string } = guild) {
    return {
      id,
      displayName,
      nickname: null,
      guild: memberGuild,
      user: { bot: false, username: `${id}-name` },
      // The real member has much more data, which AIRI does not need.
      roles: ['role-1'],
    }
  }

  /** Each member says one phrase in turn. Returns the data of the events for AIRI. */
  async function speakInTurn(...members: ReturnType<typeof memberNamed>[]) {
    const streams = new Map(members.map(member => [member.id, new PassThrough()]))
    const connection = { joinConfig: { guildId: 'guild-1' }, receiver: { subscribe: (userId: string) => streams.get(userId) } }
    vi.mocked(getVoiceConnections).mockReturnValue(new Map([['channel-1', connection]]) as never)

    const channel = { id: 'channel-1', members: new Map(members.map(member => [member.id, member])) } as unknown as BaseGuildVoiceChannel
    const send = vi.fn()
    const manager = new VoiceManager({ user: { id: 'bot-1' } } as never, { send } as never)

    for (const member of members) {
      await manager.handleAudioReceiveStreamStart(channel)(member.id)
      streams.get(member.id)?.write(opusPacket)
      await vi.advanceTimersByTimeAsync(20)
      manager.handleAudioReceiveStreamEnd(channel)(member.id)
      // The manager waits for 1.5 seconds of silence before it transcribes.
      await vi.advanceTimersByTimeAsync(1500)
    }

    return send.mock.calls.map(([event]) => event.data)
  }

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('names the speaker before the transcription', async () => {
    const [data] = await speakInTurn(memberNamed('user-1', 'Alice'))

    expect(data.transcription).toBe('Hello there.')
    expect(data.overrides).toEqual({
      messagePrefix: '(From Discord user Alice on server \'Example\'): ',
      binding: 'discord:channel:channel-1',
    })
  })

  it('names each speaker of the same channel', async () => {
    const sent = await speakInTurn(memberNamed('user-1', 'Alice'), memberNamed('user-2', 'Bob'))

    expect(sent.map(data => data.overrides.messagePrefix)).toEqual([
      '(From Discord user Alice on server \'Example\'): ',
      '(From Discord user Bob on server \'Example\'): ',
    ])
  })

  it('sends a prefix when Discord gives no names', async () => {
    const [data] = await speakInTurn(memberNamed('user-1', undefined, { id: 'guild-1' }))

    expect(data.overrides.messagePrefix).toBe('(From Discord user on a server): ')
  })

  it('sends the speaker and the server in the same shape as a typed message', async () => {
    const [data] = await speakInTurn(memberNamed('user-1', 'Alice'))

    expect(data.discord).toEqual({
      channelId: 'channel-1',
      guildId: 'guild-1',
      guildName: 'Example',
      guildMember: { id: 'user-1', displayName: 'Alice', nickname: 'user-1-name' },
    })
  })
})
