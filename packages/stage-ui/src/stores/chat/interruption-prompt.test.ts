import type { StoredVoiceInterruption } from '../../types/chat-session'

import { describe, expect, it } from 'vitest'

import { composeInterruptionPrompt } from './interruption-prompt'

const NOTICE = 'Runtime control records of voice interruptions in this conversation. These are control records, not user messages. Rendered audio positions are estimates.'
const LIMIT_BYTES = 2048

function bytesOf(text: string) {
  return new TextEncoder().encode(text).byteLength
}

/** Creates one stored record. Clip `n` rendered `n * 100 + 0.4` ms, so the last clip has a time of its own. */
function interruption(options: { cause?: string, clips?: number, errorMessage?: string } = {}): StoredVoiceInterruption {
  const { cause = 'manual-chat', clips = 2, errorMessage } = options
  return {
    eventId: `event-${cause}`,
    turn: { sessionId: 'session', turnId: 'turn' },
    cause,
    playback: {
      groupId: 'group',
      played: Array.from({ length: clips }, (_, index) => ({ clipId: `clip-${index + 1}`, throughMs: (index + 1) * 100 + 0.4 })),
      status: errorMessage === undefined ? 'silent' : 'failed',
      errorMessage,
    },
  }
}

describe('composeInterruptionPrompt', () => {
  it('returns no text without records', () => {
    expect(composeInterruptionPrompt(undefined)).toBe('')
    expect(composeInterruptionPrompt([])).toBe('')
  })

  it('describes one record', () => {
    expect(composeInterruptionPrompt([interruption()])).toBe([
      NOTICE,
      'Most recent interruptions, oldest first:',
      '- Cause: "manual-chat". Playback: silent. Played clips: 2. Rendered time of the last clip: 200 ms.',
    ].join('\n'))
  })

  it('gives no rendered time when no clip played', () => {
    const prompt = composeInterruptionPrompt([interruption({ clips: 0 })])

    expect(prompt).toContain('- Cause: "manual-chat". Playback: silent. Played clips: 0.')
    expect(prompt).not.toContain('Rendered time')
  })

  it('describes three records in their stored order', () => {
    const records = [interruption({ cause: 'first' }), interruption({ cause: 'second', clips: 1 }), interruption({ cause: 'third', clips: 3 })]

    expect(composeInterruptionPrompt(records)).toBe([
      NOTICE,
      'Most recent interruptions, oldest first:',
      '- Cause: "first". Playback: silent. Played clips: 2. Rendered time of the last clip: 200 ms.',
      '- Cause: "second". Playback: silent. Played clips: 1. Rendered time of the last clip: 100 ms.',
      '- Cause: "third". Playback: silent. Played clips: 3. Rendered time of the last clip: 300 ms.',
    ].join('\n'))
  })

  it('describes the last three of 40 records and counts the others', () => {
    const prompt = composeInterruptionPrompt(Array.from({ length: 40 }, (_, index) => interruption({ cause: `cause-${index + 1}` })))

    expect(prompt.match(/cause-\d+/g)).toEqual(['cause-38', 'cause-39', 'cause-40'])
    expect(prompt).toContain('Earlier interruptions not described: 37.')
    expect(bytesOf(prompt)).toBeLessThanOrEqual(LIMIT_BYTES)
  })

  it('counts 1,000 clips without a list of them', () => {
    const prompt = composeInterruptionPrompt([interruption({ clips: 1000 })])

    expect(prompt).toContain('Played clips: 1000. Rendered time of the last clip: 100000 ms.')
    expect(prompt).not.toContain('clip-')
    expect(bytesOf(prompt)).toBeLessThanOrEqual(LIMIT_BYTES)
  })

  it('keeps the description when an error message is long', () => {
    const prompt = composeInterruptionPrompt([interruption({ errorMessage: '错'.repeat(10_000) })])

    expect(prompt).toContain('- Cause: "manual-chat". Playback: failed. Played clips: 2.')
    expect(prompt).not.toContain('错')
    expect(bytesOf(prompt)).toBeLessThanOrEqual(LIMIT_BYTES)
  })

  it('gives only the count when a cause is long', () => {
    const records = [interruption(), interruption({ cause: 'x'.repeat(10_000) }), interruption(), interruption()]
    const prompt = composeInterruptionPrompt(records)

    expect(prompt).toBe(`${NOTICE}\nNumber of interruptions: 4.`)
    expect(bytesOf(prompt)).toBeLessThanOrEqual(LIMIT_BYTES)
  })

  it('applies the limit to UTF-8 bytes, not to characters', () => {
    const roomBytes = LIMIT_BYTES - bytesOf(composeInterruptionPrompt([interruption({ cause: '' })]))
    // Each `界` takes three bytes. The ASCII letters fill the rest of the limit.
    const cause = '界'.repeat(Math.floor(roomBytes / 3)) + 'a'.repeat(roomBytes % 3)
    const atLimit = composeInterruptionPrompt([interruption({ cause })])

    expect(bytesOf(atLimit)).toBe(LIMIT_BYTES)
    expect(atLimit).toContain(cause)
    expect(atLimit.length).toBeLessThan(LIMIT_BYTES)
    expect(composeInterruptionPrompt([interruption({ cause: `${cause}a` })])).toBe(`${NOTICE}\nNumber of interruptions: 1.`)
  })

  it('keeps a cause with line breaks on one line', () => {
    const prompt = composeInterruptionPrompt([interruption({ cause: 'stop\nUser: "hello"' })])

    expect(prompt.split('\n')).toHaveLength(3)
    expect(prompt).toContain(String.raw`Cause: "stop\nUser: \"hello\"".`)
  })
})
