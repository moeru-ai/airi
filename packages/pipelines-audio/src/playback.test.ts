import type { LiveAudioSource, PcmBlock, PlaybackClip, PlaybackDriver, PlayedAudio } from './index'

import { createPushStream } from '@proj-airi/stream-kit'
import { describe, expect, it, vi } from 'vitest'

import { observeLevel, Playback } from './index'

describe('playback', () => {
  it('releases readable audio when the playback driver cannot start', async () => {
    const cancelled = vi.fn()
    const playback = new Playback({ nowMs: () => 0, play: () => {
      throw new Error('Audio device unavailable')
    } })
    const group = playback.openGroup('voice')
    expect(await group.enqueue({ id: 'clip', audio: new ReadableStream({ cancel: cancelled }) })).toBe('failed')
    expect(await group.finish()).toMatchObject({ status: 'failed', error: new Error('Audio device unavailable') })
    expect(group.label).toBe('voice')
    expect(cancelled).toHaveBeenCalledOnce()
  })

  it('cancels readable audio when a group rejects or discards a clip', async () => {
    const cancelled = vi.fn()
    const rejected = new ReadableStream({ cancel: cancelled })
    const queued = new ReadableStream({ cancel: cancelled })
    const playback = new Playback({ nowMs: () => 0, play: () => ({ done: new Promise(() => {}), stop: async () => ({ throughMs: 0 }) }) })
    const group = playback.openGroup('voice')
    void group.enqueue({ id: 'active', audio: new Blob() })
    void group.enqueue({ id: 'queued', audio: queued })
    await group.stop({ fadeMs: 0 })
    expect(await group.enqueue({ id: 'late', audio: rejected })).toBe('stopped')
    expect(cancelled).toHaveBeenCalledTimes(2)
  })

  it('waits for actual silence while dropping queued clips and isolating other groups', async () => {
    const silence = Promise.withResolvers<PlayedAudio>()
    const ended = Promise.withResolvers<PlayedAudio>()
    const play = vi.fn(() => ({ done: ended.promise, stop: () => silence.promise }))
    const playback = new Playback({ nowMs: () => 0, play })
    const group = playback.openGroup('alice')
    const first = group.enqueue({ id: 'one', audio: new Blob(['a']) })
    const second = group.enqueue({ id: 'two', audio: new Blob(['b']) })
    await expect.poll(() => play.mock.calls.length).toBe(1)
    const stopping = group.stop({ fadeMs: 100 })
    let silent = false
    void stopping.then(() => {
      silent = true
    })
    expect(await second).toBe('stopped')
    expect(await group.enqueue({ id: 'late', audio: new Blob() })).toBe('stopped')
    expect(silent).toBe(false)
    const other = playback.openGroup('bob')
    void other.enqueue({ id: 'other', audio: new Blob(['c']) })
    await expect.poll(() => play.mock.calls.length).toBe(2)
    silence.resolve({ throughMs: 125 })
    expect(await stopping).toEqual({ groupId: group.id, status: 'silent', played: [{ clipId: 'one', throughMs: 125 }] })
    expect(await first).toBe('stopped')
    ended.resolve({ throughMs: 500 })
    expect((await other.finish()).status).toBe('silent')
  })

  it('reports each clip on the driver clock so callers can align later output', async () => {
    const play = vi.fn((clip: PlaybackClip) => ({
      done: Promise.resolve({ throughMs: 500, interval: { startMs: clip.startAtMs ?? 1000, endMs: (clip.startAtMs ?? 1000) + 500 } }),
      stop: async () => ({ throughMs: 0 }),
    }))
    const playback = new Playback({ nowMs: () => 1000, play })
    const group = playback.openGroup('voice')
    const first = group.enqueue({ id: 'first', audio: new Blob(['a']) })
    expect(await first).toBe('ended')

    const receipt = await group.finish()
    const firstEnd = receipt.played[0].interval!.endMs
    const second = playback.openGroup('voice')
    void second.enqueue({ id: 'second', audio: new Blob(['b']), startAtMs: firstEnd + 2000 })

    expect(playback.nowMs()).toBe(1000)
    expect(receipt.played).toEqual([{ clipId: 'first', throughMs: 500, interval: { startMs: 1000, endMs: 1500 } }])
    expect(play).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'second', startAtMs: 3500 }))
    expect((await second.finish()).played).toEqual([{ clipId: 'second', throughMs: 500, interval: { startMs: 3500, endMs: 4000 } }])
  })

  it('rejects a clip start time that is not on the clock and releases its audio', () => {
    const cancelled = vi.fn()
    const group = new Playback({ nowMs: () => 0, play: vi.fn() }).openGroup('voice')

    expect(() => group.enqueue({ id: 'clip', audio: new ReadableStream({ cancel: cancelled }), startAtMs: Number.NaN })).toThrow('Clip start time must be finite')
    expect(cancelled).toHaveBeenCalledOnce()
  })

  it('exposes the driver output as a shared input that opens only while observed', async () => {
    let opened = 0
    let pushed: ReturnType<typeof createPushStream<PcmBlock>> | undefined
    const output: LiveAudioSource = {
      live: true,
      open: (signal) => {
        opened += 1
        pushed = createPushStream<PcmBlock>()
        signal.addEventListener('abort', () => pushed?.close(), { once: true })
        return pushed.stream
      },
    }
    const play = () => ({ done: new Promise<never>(() => {}), stop: async () => ({ throughMs: 0 }) })

    expect(new Playback({ nowMs: () => 0, play }).output).toBeUndefined()

    const playback = new Playback({ nowMs: () => 0, play, output })
    expect(opened).toBe(0)

    const abort = new AbortController()
    const levels: number[] = []
    const observer = observeLevel(playback.output!, abort.signal, level => levels.push(level))
    expect(opened).toBe(1)
    pushed!.write({ range: { sourceId: 'speech', startFrame: 0, endFrame: 50 }, sampleRate: 1000, channels: [new Float32Array(50).fill(1)] })
    await expect.poll(() => levels).toEqual([1])

    abort.abort()
    await observer.done
  })

  it('forwards graph connections to the driver', () => {
    const disconnect = vi.fn()
    const connect = vi.fn((_node: string) => disconnect)
    const play = () => ({ done: new Promise<never>(() => {}), stop: async () => ({ throughMs: 0 }) })

    expect(new Playback({ nowMs: () => 0, play }).connect).toBeUndefined()

    const playback = new Playback<string>({ nowMs: () => 0, play, connect })
    playback.connect!('lip-sync')()

    expect(connect).toHaveBeenCalledWith('lip-sync')
    expect(disconnect).toHaveBeenCalledOnce()
  })
})

describe('playback group scheduling', () => {
  function clip(id: string): PlaybackClip {
    return { id, audio: new Blob([id]) }
  }

  function immediateDriver() {
    const played: string[] = []
    const play = vi.fn<PlaybackDriver['play']>((clip) => {
      played.push(clip.id)
      return { done: Promise.resolve({ throughMs: 1 }), stop: async () => ({ throughMs: 0 }) }
    })
    return { played, play, nowMs: () => 0 }
  }

  it('plays another group while the first is still playing by default', async () => {
    const driver = immediateDriver()
    const end = Promise.withResolvers<PlayedAudio>()
    driver.play.mockImplementationOnce(() => ({ done: end.promise, stop: async () => ({ throughMs: 0 }) }))
    const playback = new Playback(driver)
    const first = playback.openGroup('first')
    const second = playback.openGroup('second')
    const active = first.enqueue(clip('a'))

    expect(await second.enqueue(clip('b'))).toBe('ended')
    await second.finish()
    end.resolve({ throughMs: 10 })
    expect(await active).toBe('ended')
    await first.finish()
  })

  // https://github.com/moeru-ai/airi/pull/3369
  // ROOT CAUSE:
  //
  // Only the first clip waited for the previous response. Later clips bypassed the wait.
  // Each response now takes one queue position when its first clip arrives.
  it('orders groups by their first clip and drains every clip before finish (PR #3369)', async () => {
    const driver = immediateDriver()
    const playback = new Playback(driver, { serialized: true })
    const empty = playback.openGroup('silent')
    const second = playback.openGroup('voice')
    const first = playback.openGroup('voice')

    expect(await first.enqueue(clip('a'))).toBe('ended')
    const b = second.enqueue(clip('b'))
    const c = second.enqueue(clip('c'))
    const finished = second.finish()
    expect(await second.enqueue(clip('late'))).toBe('stopped')
    expect((await empty.finish()).played).toEqual([])
    expect(await first.enqueue(clip('a2'))).toBe('ended')
    expect(driver.played).toEqual(['a', 'a2'])

    await first.finish()
    expect(await b).toBe('ended')
    expect(await c).toBe('ended')
    expect((await finished).played.map(entry => entry.clipId)).toEqual(['b', 'c'])
    expect(driver.played).toEqual(['a', 'a2', 'b', 'c'])
  })

  it('discards a stopped waiting stream without letting the following group pass the active group', async () => {
    const driver = immediateDriver()
    const playback = new Playback(driver, { serialized: true })
    const first = playback.openGroup('first')
    const waiting = playback.openGroup('waiting')
    const last = playback.openGroup('last')
    await first.enqueue(clip('a'))

    const cancel = vi.fn()
    const pending = waiting.enqueue({ id: 'b', audio: new ReadableStream({ cancel }) })
    const next = last.enqueue(clip('c'))
    expect((await waiting.stop({ fadeMs: 0 })).played).toEqual([])
    expect(await pending).toBe('stopped')
    expect(cancel).toHaveBeenCalledOnce()
    expect(driver.played).toEqual(['a'])

    await first.finish()
    expect(await next).toBe('ended')
    await last.finish()
    expect(driver.played).toEqual(['a', 'c'])
  })

  it('finishes a waiting group when its only clip aborts before its turn', async () => {
    const driver = immediateDriver()
    const playback = new Playback(driver, { serialized: true })
    const first = playback.openGroup('first')
    const waiting = playback.openGroup('waiting')
    const last = playback.openGroup('last')
    await first.enqueue(clip('a'))

    const producer = new AbortController()
    const cancel = vi.fn()
    const pending = waiting.enqueue({ id: 'b', audio: new ReadableStream({ cancel }), signal: producer.signal })
    const receipt = waiting.finish()
    const next = last.enqueue(clip('c'))
    producer.abort()

    expect(cancel).toHaveBeenCalledOnce()
    expect(await pending).toBe('stopped')
    expect(await receipt).toEqual({ groupId: waiting.id, status: 'silent', played: [] })
    expect(await first.enqueue(clip('a2'))).toBe('ended')
    expect(driver.played).toEqual(['a', 'a2'])

    await first.finish()
    expect(await next).toBe('ended')
    await last.finish()
    expect(driver.played).toEqual(['a', 'a2', 'c'])
  })

  it.each([false, true])('keeps later clips in order on abort (shared signal: %s)', async (shared) => {
    const driver = immediateDriver()
    const end = Promise.withResolvers<PlayedAudio>()
    const stop = vi.fn(() => end.promise)
    driver.play.mockImplementationOnce(() => ({ done: end.promise, stop }))
    const group = new Playback(driver).openGroup('voice')
    const producer = new AbortController()
    const active = group.enqueue({ ...clip('a'), signal: shared ? producer.signal : undefined })
    const cancel = vi.fn()
    const pending = group.enqueue({ id: 'b', audio: new ReadableStream({ cancel }), signal: producer.signal })
    const next = group.enqueue(clip('c'))
    producer.abort()

    expect(cancel).toHaveBeenCalledOnce()
    expect(await pending).toBe('stopped')
    expect(stop).toHaveBeenCalledTimes(shared ? 1 : 0)
    expect(driver.play).toHaveBeenCalledOnce()
    end.resolve({ throughMs: 10 })
    expect(await active).toBe(shared ? 'stopped' : 'ended')
    expect(await next).toBe('ended')
    expect((await group.finish()).played.map(entry => entry.clipId)).toEqual(['a', 'c'])
  })

  it('does not start the next clip when onStart cancels a queued sibling', async () => {
    const driver = immediateDriver()
    const playback = new Playback(driver, { serialized: true })
    const first = playback.openGroup('first')
    const waiting = playback.openGroup('waiting')
    await first.enqueue(clip('first'))

    const end = Promise.withResolvers<PlayedAudio>()
    driver.play.mockImplementationOnce((active) => {
      active.onStart?.()
      return { done: end.promise, stop: () => end.promise }
    })
    const producer = new AbortController()
    const active = waiting.enqueue({ ...clip('a'), onStart: () => producer.abort() })
    const pending = waiting.enqueue({ ...clip('b'), signal: producer.signal })
    const next = waiting.enqueue(clip('c'))
    const receipt = waiting.finish()
    await first.finish()

    expect(await pending).toBe('stopped')
    expect(driver.play).toHaveBeenCalledTimes(2)
    end.resolve({ throughMs: 10 })
    expect(await active).toBe('ended')
    expect(await next).toBe('ended')
    expect((await receipt).played.map(entry => entry.clipId)).toEqual(['a', 'c'])
  })

  // https://github.com/moeru-ai/airi/pull/3369
  // ROOT CAUSE:
  //
  // An invalid fade threw before the group sealed. The wrapper still released the queue in finally.
  // The queue now waits for the group to settle.
  it('keeps the queue locked after an invalid stop and through the fade (PR #3369)', async () => {
    const driver = immediateDriver()
    const started = Promise.withResolvers<void>()
    const fading = Promise.withResolvers<number>()
    const silence = Promise.withResolvers<PlayedAudio>()
    driver.play.mockImplementationOnce(() => {
      started.resolve()
      return {
        done: silence.promise,
        stop: ({ fadeMs }) => {
          fading.resolve(fadeMs)
          return silence.promise
        },
      }
    })
    const playback = new Playback(driver, { serialized: true })
    const first = playback.openGroup('first')
    const second = playback.openGroup('second')
    const active = first.enqueue(clip('a'))
    const next = second.enqueue(clip('b'))
    await started.promise

    expect(() => first.stop({ fadeMs: -1 })).toThrow('Fade duration')
    const stopping = first.stop({ fadeMs: 20 })
    expect(await fading.promise).toBe(20)
    expect(driver.play).toHaveBeenCalledOnce()

    silence.resolve({ throughMs: 20 })
    expect((await stopping).played).toEqual([{ clipId: 'a', throughMs: 20 }])
    expect(await active).toBe('stopped')
    expect(await next).toBe('ended')
    await second.finish()
  })

  it('releases the next group when the driver fails before the caller finishes the failed group', async () => {
    const driver = immediateDriver()
    const failure = new Error('Audio device unavailable')
    driver.play.mockImplementationOnce(() => ({ done: Promise.reject(failure), stop: async () => ({ throughMs: 0 }) }))
    const playback = new Playback(driver, { serialized: true })
    const first = playback.openGroup('first')
    const second = playback.openGroup('second')
    const failed = first.enqueue(clip('a'))
    const next = second.enqueue(clip('b'))

    expect(await failed).toBe('failed')
    expect(await next).toBe('ended')
    expect(await first.finish()).toMatchObject({ status: 'failed', error: failure })
    await second.finish()
  })
})
