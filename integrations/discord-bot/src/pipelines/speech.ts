import type { ReadableStream } from 'node:stream/web'

import { env } from 'node:process'
import { Readable } from 'node:stream'

import { toSpeechText } from '@proj-airi/core-agent'
import { speech, streamSpeech } from '@xsai/audio'

/**
 * A stage control marker, for example `<|ACT {"emotion":"happy"}|>`. The stage removes the markers that it can parse,
 * so only a malformed marker is in a reply. An incomplete marker extends to the end of the reply.
 */
// TODO: Use the shared control token filter when https://github.com/moeru-ai/airi/pull/2105 adds it to core-agent.
const controlMarker = /<\|[\s\S]*?(?:\|>|$)/g

/** A Discord mention, channel link, or custom emoji, for example `<@123>` or `<:wave:123>`. A voice reads its digits. */
const discordTag = /<(?:a?:\w+:|[@#][!&]?)\d+>/g

/** The bot speaks its replies only when a speech server is configured. */
export function isSpeechConfigured(): boolean {
  return Boolean(env.OPENAI_TTS_API_BASE_URL)
}

/**
 * Converts a reply to the text that the speech server reads. Returns an empty string when the reply has no words.
 *
 * @example
 * toSpokenReply('<|ACT {"emotion":"happy"}|>Hello **there** <:wave:100000000000000001>')
 * // => 'Hello there'
 */
export function toSpokenReply(content: string): string {
  const spoken = toSpeechText(content.replace(controlMarker, ' ').replace(discordTag, ''))
    .replace(/[^\S\n]+/g, ' ')
    .trim()
  return /[\p{L}\p{N}]/u.test(spoken) ? spoken : ''
}

// NOTICE:
// `@xsai/audio` accepts only the `audio/ogg` label for Opus, and throws for `audio/opus`.
// Kokoro-FastAPI sends Ogg Opus with the `audio/opus` label.
// Source: `formats` in `@xsai/audio` 1.0.0-beta.15 (`dist/index.js`), and `content_type` in Kokoro-FastAPI
// (`api/src/routers/openai_compatible.py`).
// Remove this function when `@xsai/audio` accepts `audio/opus`.
async function fetchOggOpus(...request: Parameters<typeof fetch>): Promise<Response> {
  const response = await fetch(...request)
  if (!response.ok || !response.headers.get('Content-Type')?.toLowerCase().startsWith('audio/opus'))
    return response

  const headers = new Headers(response.headers)
  headers.set('Content-Type', 'audio/ogg')
  return new Response(response.body, { headers, status: response.status, statusText: response.statusText })
}

/**
 * Requests speech from the configured OpenAI-compatible server.
 *
 * The stream is Ogg Opus, which Discord plays without a transcoder. It starts before the server has the full audio.
 * The caller must play or destroy it, because an open stream keeps the request open.
 */
export async function synthesizeSpeech(text: string): Promise<Readable> {
  const response = await streamSpeech(speech({
    apiKey: env.OPENAI_TTS_API_KEY,
    baseURL: env.OPENAI_TTS_API_BASE_URL!,
    fetch: fetchOggOpus,
    model: env.OPENAI_TTS_MODEL!,
  }), {
    input: text,
    providerOptions: { speech: { outputFormat: 'opus' } },
    voice: env.OPENAI_TTS_VOICE!,
  })

  return Readable.fromWeb(response.body as ReadableStream)
}
