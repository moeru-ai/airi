import type { AudioPlayback, PlaybackGroup, PlaybackReceipt } from '@proj-airi/pipelines-audio'

import { Playback } from '@proj-airi/pipelines-audio'
import { describe, expect, it, vi } from 'vitest'

import { createSerializedPlayback } from './serialized-playback'

function receipt(groupId: string): PlaybackReceipt {
  return { groupId, played: [], status: 'silent' }
}

function fakePlayback() {
  const calls: string[] = []
  const playback: AudioPlayback = {
    nowMs: () => 0,
    openGroup(label): PlaybackGroup {
      return {
        id: label,
        label,
        enqueue: async (clip) => {
          calls.push(clip.id)
          return 'ended'
        },
        finish: async () => receipt(label),
        stop: async () => receipt(label),
      }
    },
  }
  return { calls, playback }
}

function clip(id: string) {
  return { id, audio: new Blob([id]) }
}

describe('createSerializedPlayback', () => {
  it('holds the next group until the active group finishes', async () => {
    const { calls, playback } = fakePlayback()
    const serialized = createSerializedPlayback(playback)
    const first = serialized.openGroup('first')
    const second = serialized.openGroup('second')

    const firstEnqueue = first.enqueue(clip('a'))
    const secondEnqueue = second.enqueue(clip('b'))

    await vi.waitFor(() => expect(calls).toEqual(['a']))
    await first.finish()
    await secondEnqueue

    expect(calls).toEqual(['a', 'b'])
    await firstEnqueue
  })

  it('holds the next group until the active group stops', async () => {
    const { calls, playback } = fakePlayback()
    const serialized = createSerializedPlayback(playback)
    const first = serialized.openGroup('first')
    const second = serialized.openGroup('second')

    void first.enqueue(clip('a'))
    const secondEnqueue = second.enqueue(clip('b'))

    await vi.waitFor(() => expect(calls).toEqual(['a']))
    await first.stop({ fadeMs: 0 })
    await secondEnqueue

    expect(calls).toEqual(['a', 'b'])
  })

  it('keeps clips inside one group in their own order', async () => {
    const { calls, playback } = fakePlayback()
    const serialized = createSerializedPlayback(playback)
    const group = serialized.openGroup('one')

    await group.enqueue(clip('a'))
    await group.enqueue(clip('b'))

    expect(calls).toEqual(['a', 'b'])
  })

  // https://github.com/moeru-ai/airi/pull/3369
  // ROOT CAUSE:
  //
  // Only the first clip waited for the previous response. A second clip bypassed the wait.
  // Each clip now waits for the same response before it enters the playback queue.
  it('holds every clip of the next response in order (PR #3369)', async () => {
    const { calls, playback } = fakePlayback()
    const serialized = createSerializedPlayback(playback)
    const first = serialized.openGroup('first')
    const second = serialized.openGroup('second')

    await first.enqueue(clip('a'))
    const b = second.enqueue(clip('b'))
    const c = second.enqueue(clip('c'))
    expect(calls).toEqual(['a'])

    await first.finish()
    await Promise.all([b, c])
    expect(calls).toEqual(['a', 'b', 'c'])
  })

  it('lets a stopped waiting group discard its stream without starting the next group', async () => {
    const play = vi.fn(() => ({
      done: Promise.resolve({ throughMs: 1 }),
      stop: async () => ({ throughMs: 0 }),
    }))
    const serialized = createSerializedPlayback(new Playback({ nowMs: () => 0, play }))
    const first = serialized.openGroup('first')
    const waiting = serialized.openGroup('waiting')
    const last = serialized.openGroup('last')
    await first.enqueue(clip('a'))

    const cancel = vi.fn()
    const pending = waiting.enqueue({ id: 'b', audio: new ReadableStream({ cancel }) })
    const next = last.enqueue(clip('c'))
    await waiting.stop({ fadeMs: 0 })
    expect(await pending).toBe('stopped')
    expect(cancel).toHaveBeenCalledOnce()
    expect(play).toHaveBeenCalledTimes(1)

    await first.finish()
    expect(await next).toBe('ended')
    await last.finish()
  })

  // https://github.com/moeru-ai/airi/pull/3369
  // ROOT CAUSE:
  // An invalid fade threw before the driver sealed the group. The old finally block still released the queue.
  // Start the release only after the driver accepts the stop.
  it('keeps the queue locked after an invalid stop and through the fade (PR #3369)', async () => {
    const silence = Promise.withResolvers<{ throughMs: number }>()
    const play = vi.fn(() => ({
      done: silence.promise,
      stop: () => silence.promise,
    }))
    const serialized = createSerializedPlayback(new Playback({ nowMs: () => 0, play }))
    const first = serialized.openGroup('first')
    const second = serialized.openGroup('second')
    const active = first.enqueue(clip('a'))
    const next = second.enqueue(clip('b'))
    await vi.waitFor(() => expect(play).toHaveBeenCalledOnce())

    await expect(first.stop({ fadeMs: -1 })).rejects.toThrow('Fade duration')
    const stopping = first.stop({ fadeMs: 20 })
    await Promise.resolve()
    expect(play).toHaveBeenCalledOnce()

    silence.resolve({ throughMs: 20 })
    await stopping
    expect(await active).toBe('stopped')
    expect(await next).toBe('ended')
    await second.finish()
  })
})
