import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { once } from 'node:events'
import { createServer } from 'node:http'
import { buffer, json } from 'node:stream/consumers'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { isSpeechConfigured, synthesizeSpeech, toSpokenReply } from './speech'

describe('toSpokenReply', () => {
  it('removes the formatting that has no sound', () => {
    expect(toSpokenReply('Hello **there**, see [the guide](https://example.com/guide).')).toBe('Hello there, see the guide.')
  })

  it('removes control markers, also an incomplete one at the end', () => {
    expect(toSpokenReply('<|ACT {"emotion":"happy"}|>Hello <|DELAY 1|>there.')).toBe('Hello there.')
    expect(toSpokenReply('Hello there.<|ACT {"emotion":"ha')).toBe('Hello there.')
  })

  it('removes the IDs of Discord mentions, channels, and custom emoji', () => {
    expect(toSpokenReply('Hi <@100000000000000001>, look at <#100000000000000002> <a:wave:100000000000000003>now.')).toBe('Hi , look at now.')
  })

  it.each(['', '...', '😀', '<|ACT {"emotion":"happy"}|>', '```js\nlet a\n```'])('returns no text for %j', (content) => {
    expect(toSpokenReply(content)).toBe('')
  })
})

describe('synthesizeSpeech', () => {
  let respond: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>
  const server = createServer((request, response) => void respond(request, response))

  beforeEach(async () => {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    vi.stubEnv('OPENAI_TTS_API_BASE_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`)
    vi.stubEnv('OPENAI_TTS_API_KEY', 'test-key')
    vi.stubEnv('OPENAI_TTS_MODEL', 'test-model')
    vi.stubEnv('OPENAI_TTS_VOICE', 'test-voice')
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    server.close()
    server.closeAllConnections()
    await once(server, 'close')
  })

  it('requests Opus speech with the configured model and voice', async () => {
    const received = Promise.withResolvers<{ authorization?: string, body: unknown, url?: string }>()
    respond = async (request, response) => {
      received.resolve({ authorization: request.headers.authorization, body: await json(request), url: request.url })
      response.writeHead(200, { 'Content-Type': 'audio/ogg' }).end('OggS')
    }

    await buffer(await synthesizeSpeech('Hello there.'))

    const { authorization, body, url } = await received.promise
    expect(url).toBe('/v1/audio/speech')
    expect(authorization).toBe('Bearer test-key')
    expect(body).toMatchObject({ input: 'Hello there.', model: 'test-model', response_format: 'opus', voice: 'test-voice' })
  })

  it.each(['audio/ogg', 'audio/opus'])('returns the audio of a server that labels it %s', async (contentType) => {
    respond = (_request, response) => {
      response.writeHead(200, { 'Content-Type': contentType }).end('OggS')
    }

    const audio = await buffer(await synthesizeSpeech('Hello there.'))

    expect(audio.toString()).toBe('OggS')
  })

  it('rejects when the server refuses the request', async () => {
    respond = (_request, response) => {
      response.writeHead(400, { 'Content-Type': 'application/json' }).end('{"detail":"voice not found"}')
    }

    await expect(synthesizeSpeech('Hello there.')).rejects.toThrow('400')
  })

  it('rejects audio in a format that Discord cannot play', async () => {
    respond = (_request, response) => {
      response.writeHead(200, { 'Content-Type': 'audio/mpeg' }).end('ID3')
    }

    await expect(synthesizeSpeech('Hello there.')).rejects.toThrow('audio/mpeg')
  })
})

describe('isSpeechConfigured', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it.each([
    ['', false],
    ['http://localhost:8880/v1', true],
  ])('reads the server URL %j as %j', (url, expected) => {
    vi.stubEnv('OPENAI_TTS_API_BASE_URL', url)

    expect(isSpeechConfigured()).toBe(expected)
  })
})
