import type { BaseGuildVoiceChannel } from 'discord.js'

import { Buffer } from 'node:buffer'
import { PassThrough } from 'node:stream'

import OpusScript from 'opusscript'

import { createAudioPlayer, getVoiceConnections } from '@discordjs/voice'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { openaiTranscribe } from '../../../pipelines/tts'
import { VoiceManager } from './summon'

vi.mock('@discordjs/voice', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@discordjs/voice')>()
  return { ...actual, createAudioPlayer: vi.fn(), createAudioResource: vi.fn(), getVoiceConnections: vi.fn() }
})

vi.mock('../../../pipelines/tts', () => ({
  openaiTranscribe: vi.fn(),
}))

/** One Opus packet has 20 ms of sound, which decodes to 320 samples of 16 bits. */
const samplesPerPacket = 320

/** A complete Opus packet that decodes to silence. */
const silentPacket = Buffer.from([0xF8, 0xFF, 0xFE])

function loudPacket(): Buffer {
  const samples = Int16Array.from({ length: samplesPerPacket }, (_, index) => index % 32 < 16 ? 30_000 : -30_000)
  const encoder = new OpusScript(16000, 1)
  const packet = Buffer.from(encoder.encode(Buffer.from(samples.buffer), samplesPerPacket))
  encoder.delete()
  return packet
}

/** Stands in for the speech server. The transcript gives the length of the audio, so that a test can recognize a phrase. */
async function transcriptOf(wav: Buffer): Promise<string> {
  const wavHeaderBytes = 44
  return `${(wav.length - wavHeaderBytes) / 2 / samplesPerPacket} packets`
}

async function slowTranscriptOf(wav: Buffer): Promise<string> {
  await new Promise(resolve => setTimeout(resolve, 5000))
  return transcriptOf(wav)
}

describe('voiceManager speakers who overlap', () => {
  let streams: Map<string, PassThrough>
  let channel: BaseGuildVoiceChannel
  let manager: VoiceManager
  let send: ReturnType<typeof vi.fn>

  /** Sends the sound of a member who already speaks, 20 ms per packet. */
  async function sendSound(memberId: string, packetCount: number, packet: Buffer = silentPacket) {
    for (let index = 0; index < packetCount; index++) {
      streams.get(memberId)?.write(packet)
      await vi.advanceTimersByTimeAsync(20)
    }
  }

  async function speak(memberId: string, packetCount: number, packet: Buffer = silentPacket) {
    await manager.handleAudioReceiveStreamStart(channel)(memberId)
    await sendSound(memberId, packetCount, packet)
    manager.handleAudioReceiveStreamEnd(channel)(memberId)
  }

  function sentPhrases() {
    return send.mock.calls.map(([event]) => `${event.data.discord.guildMember.id}: ${event.data.transcription}`)
  }

  async function playReply() {
    const player = { state: { status: 'playing' }, on: vi.fn(), play: vi.fn(), stop: vi.fn(), removeAllListeners: vi.fn() }
    vi.mocked(createAudioPlayer).mockReturnValue(player as never)
    await manager.playAudioStream('alice', new PassThrough())
    return player
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.mocked(openaiTranscribe).mockReset().mockImplementation(transcriptOf)

    const memberIds = ['alice', 'bob']
    streams = new Map(memberIds.map(id => [id, new PassThrough()]))
    const connection = {
      joinConfig: { guildId: 'guild-1' },
      receiver: { subscribe: (memberId: string) => streams.get(memberId) },
      subscribe: vi.fn(),
    }
    vi.mocked(getVoiceConnections).mockReturnValue(new Map([['channel-1', connection]]) as never)

    const members = memberIds.map(id => ({ id, displayName: id, guild: { id: 'guild-1' }, user: { bot: false } }))
    channel = { id: 'channel-1', members: new Map(members.map(member => [member.id, member])) } as never
    send = vi.fn()
    manager = new VoiceManager({ user: { id: 'bot-1' } } as never, { send } as never)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // https://github.com/moeru-ai/airi/issues/3656
  // ROOT CAUSE:
  //
  // If two members speak close together, only the last phrase reaches AIRI.
  // All members shared one timer, and its callback cleared all buffers.
  //
  // clearTimeout(this.transcriptionTimeout)
  //
  // We fixed this by giving each member a timer, which takes only the buffers of that member.
  // clearTimeout(state.transcriptionTimeout)
  it.each([100, 500, 1400])('issue #3656: sends both phrases when a second member speaks %i ms after the first', async (gapMs) => {
    await speak('alice', 2)
    await vi.advanceTimersByTimeAsync(gapMs)
    await speak('bob', 3)
    await vi.advanceTimersByTimeAsync(1500)

    expect(sentPhrases()).toEqual(['alice: 2 packets', 'bob: 3 packets'])
  })

  // https://github.com/moeru-ai/airi/issues/3656
  it('issue #3656: sends a phrase while another member still speaks', async () => {
    await speak('alice', 2)
    await manager.handleAudioReceiveStreamStart(channel)('bob')
    await sendSound('bob', 75)

    expect(sentPhrases()).toEqual(['alice: 2 packets'])

    await sendSound('bob', 125)
    manager.handleAudioReceiveStreamEnd(channel)('bob')
    await vi.advanceTimersByTimeAsync(1500)
    expect(sentPhrases()).toEqual(['alice: 2 packets', 'bob: 200 packets'])
  })

  it('joins the parts of a phrase when another member speaks in the pause', async () => {
    await speak('alice', 2)
    await vi.advanceTimersByTimeAsync(500)
    await speak('bob', 1)
    await vi.advanceTimersByTimeAsync(500)
    await speak('alice', 3)
    await vi.advanceTimersByTimeAsync(1500)

    expect(sentPhrases()).toEqual(['bob: 1 packets', 'alice: 5 packets'])
  })

  // https://github.com/moeru-ai/airi/issues/3656
  // ROOT CAUSE:
  //
  // If a member stops speaking during a transcription, the phrase does not reach AIRI.
  // The bot cleared the buffers of the member in that time.
  //
  // if (this.activeAudioPlayer || this.processingVoice)
  //
  // We fixed this by adding finished phrases to a queue.
  // this.transcriptionQueue = this.transcriptionQueue.then(...)
  it('issue #3656: sends the phrases in order when a second member speaks during a slow transcription', async () => {
    vi.mocked(openaiTranscribe).mockImplementationOnce(slowTranscriptOf)

    await speak('alice', 2)
    await vi.advanceTimersByTimeAsync(1600)
    await speak('bob', 3)
    await vi.advanceTimersByTimeAsync(6000)

    expect(sentPhrases()).toEqual(['alice: 2 packets', 'bob: 3 packets'])
  })

  it('keeps the phrases of one member apart when they wait for a slow transcription', async () => {
    vi.mocked(openaiTranscribe).mockImplementationOnce(slowTranscriptOf)

    await speak('alice', 2)
    await vi.advanceTimersByTimeAsync(1600)
    await speak('bob', 3)
    await vi.advanceTimersByTimeAsync(1600)
    await speak('bob', 4)
    await vi.advanceTimersByTimeAsync(6000)

    expect(sentPhrases()).toEqual(['alice: 2 packets', 'bob: 3 packets', 'bob: 4 packets'])
  })

  it('sends the next phrase after a transcription fails', async () => {
    vi.mocked(openaiTranscribe).mockRejectedValueOnce(new Error('connect ECONNREFUSED'))

    await speak('alice', 2)
    await vi.advanceTimersByTimeAsync(500)
    await speak('bob', 3)
    await vi.advanceTimersByTimeAsync(1500)

    expect(openaiTranscribe).toHaveBeenCalledTimes(2)
    expect(sentPhrases()).toEqual(['bob: 3 packets'])
  })

  it('keeps a finished phrase when another member speaks quietly over a reply', async () => {
    await speak('alice', 2)
    await playReply()
    await speak('bob', 40)
    await vi.advanceTimersByTimeAsync(1500)

    expect(sentPhrases()).toEqual(['alice: 2 packets'])
  })

  it('stops a reply when a member speaks loudly over it, and sends what the member said', async () => {
    await speak('alice', 2)
    await vi.advanceTimersByTimeAsync(1500)
    const player = await playReply()
    await speak('bob', 40, loudPacket())

    expect(player.stop).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(1500)
    expect(sentPhrases()).toEqual(['alice: 2 packets', 'bob: 40 packets'])
  })
})
