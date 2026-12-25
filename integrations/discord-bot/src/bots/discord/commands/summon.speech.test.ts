import type { AudioPlayer } from '@discordjs/voice'
import type { BaseGuildVoiceChannel, ChatInputCommandInteraction } from 'discord.js'

import { Buffer } from 'node:buffer'
import { PassThrough } from 'node:stream'

import OpusScript from 'opusscript'

import { entersState, getVoiceConnections, joinVoiceChannel } from '@discordjs/voice'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { synthesizeSpeech } from '../../../pipelines/speech'
import { VoiceManager } from './summon'

vi.mock('@discordjs/voice', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@discordjs/voice')>()
  return { ...actual, entersState: vi.fn(), getVoiceConnections: vi.fn(), joinVoiceChannel: vi.fn() }
})

vi.mock('../../../pipelines/speech', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../pipelines/speech')>()
  return { ...actual, synthesizeSpeech: vi.fn() }
})

/** Writes one Ogg page with one packet for each buffer. A packet must be shorter than 255 bytes. */
function oggPage(...packets: Buffer[]): Buffer {
  const header = Buffer.alloc(27)
  header.write('OggS')
  header.writeUInt8(packets.length, 26)
  return Buffer.concat([header, Buffer.from(packets.map(packet => packet.length)), ...packets])
}

/** One Opus packet with 20 ms of a sound that is loud enough to interrupt the bot. */
function loudPacket(): Buffer {
  const samples = Int16Array.from({ length: 320 }, (_, index) => index % 32 < 16 ? 30_000 : -30_000)
  const encoder = new OpusScript(16000, 1)
  const packet = Buffer.from(encoder.encode(Buffer.from(samples.buffer), samples.length))
  encoder.delete()
  return packet
}

const oggHeaders = Buffer.concat([oggPage(Buffer.from('OpusHead')), oggPage(Buffer.from('OpusTags'))])

describe('voiceManager voice replies', () => {
  /** The Opus packets that Discord receives, without the silence that the player adds. */
  let playedPackets: string[]
  let manager: VoiceManager
  let connectionState: { status: string }
  let channel: BaseGuildVoiceChannel
  /** The sound of the member in the voice channel. */
  let memberSound: PassThrough

  beforeEach(async () => {
    vi.stubEnv('OPENAI_TTS_API_BASE_URL', 'http://localhost:8880/v1')
    vi.mocked(synthesizeSpeech).mockReset()

    playedPackets = []
    connectionState = { status: 'ready' }
    memberSound = new PassThrough()
    const connection = {
      state: connectionState,
      on: vi.fn(),
      joinConfig: { guildId: 'guild-1' },
      receiver: { speaking: { on: vi.fn() }, subscribe: () => memberSound },
      // The real connection registers itself in the same way.
      subscribe: (player: AudioPlayer) => (player as unknown as { subscribe: (target: unknown) => void }).subscribe(connection),
      setSpeaking: vi.fn(),
      dispatchAudio: vi.fn(),
      prepareAudioPacket: (packet: Buffer) => {
        if (packet.toString().startsWith('packet'))
          playedPackets.push(packet.toString())
      },
    }
    vi.mocked(getVoiceConnections).mockReturnValueOnce(new Map() as never).mockReturnValue(new Map([['channel-1', connection]]) as never)
    vi.mocked(joinVoiceChannel).mockReturnValue(connection as never)
    vi.mocked(entersState).mockResolvedValue(connection as never)

    manager = new VoiceManager({ user: { id: 'bot-1' } } as never, {} as never)
    const interaction = { reply: vi.fn(), editReply: vi.fn() } as unknown as ChatInputCommandInteraction
    const member = { id: 'alice', displayName: 'Alice', guild: { id: 'guild-1' }, user: { bot: false } }
    channel = { id: 'channel-1', name: 'General', guild: { id: 'guild-1', members: { me: null } }, members: new Map([['alice', member]]) } as unknown as BaseGuildVoiceChannel
    await manager.joinChannel(interaction, channel)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it('plays the speech of a reply in the voice channel', async () => {
    const audio = new PassThrough()
    vi.mocked(synthesizeSpeech).mockResolvedValue(audio)

    await manager.speak('channel-1', 'Hello **there**.')
    audio.end(Buffer.concat([oggHeaders, oggPage(Buffer.from('packet 1'), Buffer.from('packet 2'))]))

    await vi.waitFor(() => expect(playedPackets).toEqual(['packet 1', 'packet 2']))
    expect(synthesizeSpeech).toHaveBeenCalledExactlyOnceWith('Hello there.')
  })

  it('keeps the speech when the server pauses between two sentences', async () => {
    const audio = new PassThrough()
    vi.mocked(synthesizeSpeech).mockResolvedValue(audio)

    await manager.speak('channel-1', 'Hello. How are you?')
    audio.write(Buffer.concat([oggHeaders, oggPage(Buffer.from('packet 1'))]))
    await vi.waitFor(() => expect(playedPackets).toEqual(['packet 1']))
    // The default player stops after 5 missed frames, which is 100 ms.
    await new Promise(resolve => setTimeout(resolve, 300))
    audio.end(oggPage(Buffer.from('packet 2')))

    await vi.waitFor(() => expect(playedPackets).toEqual(['packet 1', 'packet 2']))
  })

  it('requests no speech for a channel that the bot did not join', async () => {
    await manager.speak('channel-2', 'Hello there.')

    expect(synthesizeSpeech).not.toHaveBeenCalled()
  })

  it('requests no speech for a reply without words', async () => {
    await manager.speak('channel-1', '...')

    expect(synthesizeSpeech).not.toHaveBeenCalled()
  })

  it('requests no speech when no speech server is configured', async () => {
    vi.stubEnv('OPENAI_TTS_API_BASE_URL', '')

    await manager.speak('channel-1', 'Hello there.')

    expect(synthesizeSpeech).not.toHaveBeenCalled()
  })

  it('does not reject when the speech server fails', async () => {
    vi.mocked(synthesizeSpeech).mockRejectedValue(new Error('connect ECONNREFUSED'))

    await expect(manager.speak('channel-1', 'Hello there.')).resolves.toBeUndefined()
  })

  it('drops the speech of an older reply that arrives after a newer one', async () => {
    const olderSpeech = Promise.withResolvers<PassThrough>()
    const older = new PassThrough()
    const newer = new PassThrough()
    vi.mocked(synthesizeSpeech).mockReturnValueOnce(olderSpeech.promise).mockResolvedValueOnce(newer)

    const speaking = manager.speak('channel-1', 'First reply.')
    await manager.speak('channel-1', 'Second reply.')
    olderSpeech.resolve(older)
    await speaking
    newer.end(Buffer.concat([oggHeaders, oggPage(Buffer.from('packet 1'))]))

    expect(older.destroyed).toBe(true)
    await vi.waitFor(() => expect(playedPackets).toEqual(['packet 1']))
  })

  it('survives a stream error after a newer reply replaced the speech', async () => {
    const older = new PassThrough()
    const newer = new PassThrough()
    vi.mocked(synthesizeSpeech).mockResolvedValueOnce(older).mockResolvedValueOnce(newer)

    await manager.speak('channel-1', 'First reply.')
    await manager.speak('channel-1', 'Second reply.')
    older.destroy(new Error('socket hang up'))
    newer.end(Buffer.concat([oggHeaders, oggPage(Buffer.from('packet 1'))]))

    await vi.waitFor(() => expect(playedPackets).toEqual(['packet 1']))
  })

  it('drops a reply that still waits for its speech when a member interrupts the bot', async () => {
    const playing = new PassThrough()
    const waitingSpeech = Promise.withResolvers<PassThrough>()
    const waiting = new PassThrough()
    vi.mocked(synthesizeSpeech).mockResolvedValueOnce(playing).mockReturnValueOnce(waitingSpeech.promise)

    await manager.speak('channel-1', 'First reply.')
    playing.write(Buffer.concat([oggHeaders, oggPage(Buffer.from('packet 1'))]))
    await vi.waitFor(() => expect(playedPackets).toEqual(['packet 1']))
    const speaking = manager.speak('channel-1', 'Second reply.')
    await manager.handleAudioReceiveStreamStart(channel)('alice')
    const packet = loudPacket()
    for (let index = 0; index < 40; index++)
      memberSound.write(packet)
    await vi.waitFor(() => expect(playing.destroyed).toBe(true))
    waitingSpeech.resolve(waiting)
    await speaking

    expect(waiting.destroyed).toBe(true)
  })

  // The bot ignores what users say while a player is active, so a paused player blocks voice input.
  it('ends the speech when the voice connection is lost', async () => {
    const audio = new PassThrough()
    vi.mocked(synthesizeSpeech).mockResolvedValue(audio)

    await manager.speak('channel-1', 'Hello there.')
    audio.write(Buffer.concat([oggHeaders, oggPage(Buffer.from('packet 1'))]))
    await vi.waitFor(() => expect(playedPackets).toEqual(['packet 1']))
    connectionState.status = 'disconnected'

    await vi.waitFor(() => expect(audio.destroyed).toBe(true))
  })

  it('closes the speech request when no audio arrives within 15 seconds', async () => {
    const audio = new PassThrough()
    vi.mocked(synthesizeSpeech).mockResolvedValue(audio)
    vi.useFakeTimers()

    await manager.speak('channel-1', 'Hello there.')
    await vi.advanceTimersByTimeAsync(14_999)
    expect(audio.destroyed).toBe(false)
    await vi.advanceTimersByTimeAsync(1)

    expect(audio.destroyed).toBe(true)
  })
})
