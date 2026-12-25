import type { BaseGuildVoiceChannel } from 'discord.js'

import { Buffer } from 'node:buffer'
import { PassThrough } from 'node:stream'

import { getVoiceConnections } from '@discordjs/voice'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { openaiTranscribe } from '../../../pipelines/tts'
import { VoiceManager } from './summon'

vi.mock('@discordjs/voice', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@discordjs/voice')>()
  return { ...actual, getVoiceConnections: vi.fn() }
})

vi.mock('../../../pipelines/tts', () => ({
  openaiTranscribe: vi.fn(),
}))

describe('voiceManager transcriptions', () => {
  /** A complete Opus packet that decodes to 20 ms of silence. The transcription is mocked, so the sound is not important. */
  const opusPacket = Buffer.from([0xF8, 0xFF, 0xFE])

  /** Speaks one phrase that the transcription server hears as `transcription`, and returns the events for AIRI. */
  async function speak(transcription: string) {
    vi.mocked(openaiTranscribe).mockResolvedValue(transcription)

    const receiveStream = new PassThrough()
    const connection = { joinConfig: { guildId: 'guild-1' }, receiver: { subscribe: () => receiveStream } }
    vi.mocked(getVoiceConnections).mockReturnValue(new Map([['channel-1', connection]]) as never)

    const member = { id: 'user-1', displayName: 'Speaker', guild: { id: 'guild-1' }, user: { bot: false } }
    const channel = { id: 'channel-1', members: new Map([['user-1', member]]) } as unknown as BaseGuildVoiceChannel
    const send = vi.fn()
    const manager = new VoiceManager({ user: { id: 'bot-1' } } as never, { send } as never)

    await manager.handleAudioReceiveStreamStart(channel)('user-1')
    receiveStream.write(opusPacket)
    await vi.advanceTimersByTimeAsync(20)
    manager.handleAudioReceiveStreamEnd(channel)('user-1')
    // The manager waits for 1.5 seconds of silence before it transcribes.
    await vi.advanceTimersByTimeAsync(1500)

    expect(openaiTranscribe).toHaveBeenCalledTimes(1)
    return send
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.mocked(openaiTranscribe).mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // ROOT CAUSE:
  //
  // Speech recognizers transcribe noise as punctuation, or as a sound label in brackets.
  // Only empty text and "[BLANK_AUDIO]" were rejected, so AIRI replied to noise.
  //
  // We fixed this by a check that a letter or a digit is left after the labels are removed.
  it.each(['...', ' . ', '(wind)', '[Music]', '*sighs*', '(wind) [Music].', '[BLANK_AUDIO]'])('does not send the noise %j', async (transcription) => {
    const send = await speak(transcription)

    expect(send).not.toHaveBeenCalled()
  })

  it.each(['Hello there.', '(laughs) That is funny.', '42', '你好', 'はい。'])('sends the speech %j', async (transcription) => {
    const send = await speak(transcription)

    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'input:text:voice',
      data: expect.objectContaining({ transcription }),
    }))
  })
})
