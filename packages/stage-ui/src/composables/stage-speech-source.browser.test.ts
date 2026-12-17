import { expect, it, vi } from 'vitest'

import { StageSpeechSource } from './stage-speech-source'

// At 192 kHz the default worklet connected but produced no vowel frames.
it.each([44100, 48000, 96000, 192000])('drives and releases the mouth at %i Hz with one playback connection', async (sampleRate) => {
  const context = new AudioContext({ sampleRate })
  const tone = context.createOscillator()
  const disconnect = vi.fn(() => tone.disconnect())
  const connect = vi.fn((node: AudioNode) => {
    tone.connect(node)
    return disconnect
  })
  const source = new StageSpeechSource(context, connect, 'k2d')
  try {
    await context.resume()
    await Promise.all([source.setup(), source.setup()])
    expect(connect).toHaveBeenCalledOnce()
    tone.start()
    expect(source.sample(0.016)).toBeUndefined()
    source.setPlaying(true)
    await expect.poll(() => source.sample(0.016)?.open).toBeGreaterThan(0.1)
    const peak = source.sample(0)!.open
    source.setPlaying(false)
    const release = source.sample(0.06)!
    expect(release.open).toBeCloseTo(peak / 2)
    expect(Object.values(release.vowels).every(value => value === 0)).toBe(true)
    expect(source.sample(0.06)?.open).toBe(0)
    expect(source.sample(0.016)).toBeUndefined()
    source.setPlaying(true)
    expect(source.sample(0)?.open).toBe(0)
    expect(source.sample(0.05)?.open).toBeGreaterThan(0)
    source.reset()
    expect(source.sample(0)?.open).toBe(0)
    source.dispose()
    expect(disconnect).toHaveBeenCalledOnce()
  }
  finally {
    source.dispose()
    await context.close()
  }
})

it('does not connect a worklet after the stage switches renderers', async () => {
  const context = new AudioContext({ sampleRate: 48000 })
  const connect = vi.fn(() => vi.fn())
  const source = new StageSpeechSource(context, connect, 'k2d')
  try {
    const pending = source.setup()
    source.dispose()
    await pending
    expect(connect).not.toHaveBeenCalled()
  }
  finally {
    await context.close()
  }
})

it('keeps Live2D mouth sampling available and detaches playback on disposal', async () => {
  const context = new AudioContext({ sampleRate: 48000 })
  const tone = context.createOscillator()
  const source = new StageSpeechSource(context, (node) => {
    tone.connect(node)
    return () => tone.disconnect(node)
  }, 'live2d')
  try {
    await context.resume()
    await source.setup()
    tone.start()
    await expect.poll(() => source.getMouthOpen()).toBeGreaterThan(0)
    source.dispose()
    expect(source.getMouthOpen()).toBe(0)
  }
  finally {
    source.dispose()
    await context.close()
  }
})
