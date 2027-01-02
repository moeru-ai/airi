import type { Eventa } from '@moeru/eventa'

import type { VoiceCommand, VoiceRule } from './types'

import { createContext, defineEventa } from '@moeru/eventa'
import { describe, expect, it } from 'vitest'

import { VoiceController } from '../controller'
import { emission, isEvent, VoicePolicy } from './engine'
import { endJudgedSignal, inputActivitySignal, inputBegunEvent, inputCapturingEvent, inputSettledEvent, inputTranscriptEvent, pausedSignal, speechActivitySignal } from './events'
import { createEndJudgementRule, createPauseRule, createSpeechActivityRule } from './rules'

/** Lets the engine queue drain. The queue awaits each handler. */
function flush() {
  return new Promise(resolve => setTimeout(resolve, 0))
}

/**
 * An engine with a fake runtime. A `begin` command becomes a `begun` event, like the controller does.
 *
 * @example
 * const harness = createHarness([createPauseRule()])
 * harness.emit(inputBegunEvent, { inputId: 'one', sessionId: 'alice', start: { kind: 'after-silence' } })
 */
function createHarness(rules: VoiceRule<unknown>[], options: { contextRevision?: () => number } = {}) {
  const events = createContext()
  const commands: VoiceCommand[] = []
  const seen: Eventa<unknown>[] = []
  let next = 0
  const policy = new VoicePolicy(events, {
    contextRevision: options.contextRevision,
    execute: (command) => {
      commands.push(command)
      if (command.type === 'begin') {
        next += 1
        void events.emit(inputBegunEvent, { inputId: `input-${next}`, sessionId: command.input.sessionId, start: command.input.start, cause: command.input.cause })
      }
    },
  })
  for (const rule of rules)
    policy.addRule(rule)
  events.on(inputActivitySignal, event => void seen.push(event))
  events.on(pausedSignal, event => void seen.push(event))

  return {
    events,
    policy,
    commands,
    seen,
    emit<P>(eventa: Eventa<P>, body: P) {
      void events.emit(eventa, body)
    },
    /** One VAD window of `ms` milliseconds. */
    window(startFrame: number, ms: number, score: number, extra: { accepted?: boolean } = {}) {
      void events.emit(speechActivitySignal, { range: { sourceId: 'mic', startFrame, endFrame: startFrame + ms }, durationMs: ms, score, discontinuity: false, ...extra })
    },
  }
}

describe('voicePolicy', () => {
  it('delivers events that a rule emits after the current event reaches every rule', async () => {
    const ping = defineEventa<{ inputId: string }>('proj-airi:voice:test:ping')
    const pong = defineEventa<{ inputId: string }>('proj-airi:voice:test:pong')
    const order: string[] = []
    const first: VoiceRule<null> = {
      name: 'first',
      initial: () => null,
      reduce: (state, event) => {
        order.push(`first:${event.id.split(':').at(-1)}`)
        return isEvent(event, ping) ? { state, emit: [emission(pong, event.body)] } : { state }
      },
    }
    const second: VoiceRule<null> = { name: 'second', initial: () => null, reduce: (state, event) => {
      order.push(`second:${event.id.split(':').at(-1)}`)
      return { state }
    } }
    const harness = createHarness([first, second] as VoiceRule<unknown>[])

    harness.emit(ping, { inputId: 'one' })
    await flush()

    expect(order).toEqual(['first:ping', 'second:ping', 'first:pong', 'second:pong'])
  })

  it('runs only the first seal or cancel of an input', async () => {
    const sealer: VoiceRule<null> = { name: 'sealer', initial: () => null, reduce: (state, event) => isEvent(event, inputCapturingEvent)
      ? { state, commands: [{ type: 'seal', inputId: event.body.inputId }, { type: 'cancel', inputId: event.body.inputId, reason: 'late' }] }
      : { state } }
    const harness = createHarness([sealer] as VoiceRule<unknown>[])

    harness.emit(inputBegunEvent, { inputId: 'one', sessionId: 'alice', start: { kind: 'after-silence' } })
    harness.emit(inputCapturingEvent, { inputId: 'one', from: { sourceId: 'mic', frame: 0 } })
    await flush()

    expect(harness.commands).toEqual([{ type: 'seal', inputId: 'one' }])
  })

  it('keeps the transcript revision when the provider republishes the same text', async () => {
    const harness = createHarness([])
    harness.emit(inputBegunEvent, { inputId: 'one', sessionId: 'alice', start: { kind: 'after-silence' } })
    harness.emit(inputTranscriptEvent, { inputId: 'one', text: 'turn on the light' })
    await flush()
    const read = harness.policy.revisions('one')

    harness.emit(inputTranscriptEvent, { inputId: 'one', text: 'turn on the light' })
    await flush()
    expect(harness.policy.isCurrent('one', read)).toBe(true)

    harness.emit(inputTranscriptEvent, { inputId: 'one', text: 'turn on the light please' })
    await flush()
    expect(harness.policy.isCurrent('one', read)).toBe(false)
  })
})

describe('createSpeechActivityRule', () => {
  function create(options: Partial<Parameters<typeof createSpeechActivityRule>[0]> = {}) {
    return createSpeechActivityRule({ target: () => ({ sessionId: 'alice', interruptTurns: [] }), minSpeechMs: 64, silenceMs: 96, preRollMs: 0, ...options })
  }

  it('begins an accepted speech onset, counts its first window, and seals after the silence limit', async () => {
    const harness = createHarness([create()] as VoiceRule<unknown>[])
    harness.window(0, 32, 0.9, { accepted: true })
    await flush()
    harness.emit(inputCapturingEvent, { inputId: 'input-1', from: { sourceId: 'mic', frame: 0 } })
    for (const start of [32, 64, 96, 128, 160])
      harness.window(start, 32, start < 96 ? 0.9 : 0)
    await flush()

    expect(harness.commands).toEqual([
      { type: 'begin', input: { sessionId: 'alice', interruptTurns: [], cause: 'speech', start: { kind: 'speech-onset', at: { sourceId: 'mic', frame: 0 }, preRollMs: 0 } } },
      { type: 'seal', inputId: 'input-1', at: { sourceId: 'mic', frame: 192 } },
    ])
    expect(harness.seen.filter(event => isEvent(event, inputActivitySignal)).map(event => (event.body as { speech: boolean }).speech)).toEqual([true, true, true, false, false, false])
  })

  it('counts windows that arrive before a wake input reports its first frame', async () => {
    const harness = createHarness([create()] as VoiceRule<unknown>[])
    void harness.events.emit(speechActivitySignal, { range: { sourceId: 'mic', startFrame: 0, endFrame: 32 }, durationMs: 32, score: 0.9, discontinuity: false, accepted: true, wake: { sessionId: 'alice', interruptTurns: [] } })
    await flush()
    // Capture starts at frame 32 after playback silence. Its VAD windows arrive before the `capturing` event.
    harness.window(32, 32, 0.9)
    harness.window(64, 32, 0.9)
    await flush()
    expect(harness.seen).toEqual([])

    harness.emit(inputCapturingEvent, { inputId: 'input-1', from: { sourceId: 'mic', frame: 32 } })
    await flush()

    expect(harness.seen.map(event => (event.body as { range: { startFrame: number } }).range.startFrame)).toEqual([32, 64])
  })

  /** Begins `input-1` with a wake word in the window [0, 32). The first frame of its capture is not known yet. */
  async function wake(harness: ReturnType<typeof createHarness>) {
    harness.emit(speechActivitySignal, { range: { sourceId: 'mic', startFrame: 0, endFrame: 32 }, durationMs: 32, score: 0.9, discontinuity: false, accepted: true, wake: { sessionId: 'alice', interruptTurns: [] } })
    await flush()
  }

  function countedStarts(harness: ReturnType<typeof createHarness>) {
    return harness.seen.filter(event => isEvent(event, inputActivitySignal)).map(event => (event.body as { range: { startFrame: number } }).range.startFrame)
  }

  // https://github.com/moeru-ai/airi/issues/3909
  //
  // ROOT CAUSE:
  //
  // If capture starts inside a VAD window, `count()` skipped that straddling window and kept `from.frame` as the end.
  // Each later window then looked like it followed an audio gap.
  //
  // We fixed this by an alignment to `range.endFrame` of the straddling window.
  describe('issue #3909: a wake capture that starts at any frame of a VAD window', () => {
    const captureStarts = [
      { from: 32, counted: [32, 64, 96, 128, 160, 192] },
      { from: 33, counted: [64, 96, 128, 160, 192] },
      { from: 48, counted: [64, 96, 128, 160, 192] },
      { from: 63, counted: [64, 96, 128, 160, 192] },
      { from: 64, counted: [64, 96, 128, 160, 192] },
    ]

    it.each(captureStarts)('counts live windows and seals when capture starts at frame $from', async ({ from, counted }) => {
      const harness = createHarness([create()] as VoiceRule<unknown>[])
      await wake(harness)
      harness.emit(inputCapturingEvent, { inputId: 'input-1', from: { sourceId: 'mic', frame: from } })
      for (const start of [32, 64, 96, 128, 160, 192])
        harness.window(start, 32, start < 128 ? 0.9 : 0)
      await flush()

      expect(countedStarts(harness)).toEqual(counted)
      expect(harness.commands.slice(1)).toEqual([{ type: 'seal', inputId: 'input-1', at: { sourceId: 'mic', frame: 224 } }])
    })

    it.each(captureStarts)('counts waiting windows and seals when capture starts at frame $from', async ({ from, counted }) => {
      const harness = createHarness([create()] as VoiceRule<unknown>[])
      await wake(harness)
      for (const start of [32, 64, 96])
        harness.window(start, 32, 0.9)
      await flush()
      expect(harness.seen).toEqual([])

      harness.emit(inputCapturingEvent, { inputId: 'input-1', from: { sourceId: 'mic', frame: from } })
      for (const start of [128, 160, 192])
        harness.window(start, 32, 0)
      await flush()

      expect(countedStarts(harness)).toEqual(counted)
      expect(harness.commands.slice(1)).toEqual([{ type: 'seal', inputId: 'input-1', at: { sourceId: 'mic', frame: 224 } }])
    })

    it('adds no speech duration from the straddling window', async () => {
      const harness = createHarness([create({ minSpeechMs: 64 })] as VoiceRule<unknown>[])
      await wake(harness)
      harness.emit(inputCapturingEvent, { inputId: 'input-1', from: { sourceId: 'mic', frame: 48 } })
      // The straddling window and one full window have speech. Only the full window counts, and 32 ms is too short.
      for (const start of [32, 64, 96, 128, 160])
        harness.window(start, 32, start < 96 ? 0.9 : 0)
      await flush()

      expect(harness.commands.at(-1)).toEqual({ type: 'cancel', inputId: 'input-1', reason: 'Speech segment was too short' })
    })

    it('adds no silence duration from the straddling window', async () => {
      const harness = createHarness([create({ silenceMs: 96 })] as VoiceRule<unknown>[])
      await wake(harness)
      harness.emit(inputCapturingEvent, { inputId: 'input-1', from: { sourceId: 'mic', frame: 48 } })
      for (const start of [32, 64, 96])
        harness.window(start, 32, 0)
      await flush()
      expect(countedStarts(harness)).toEqual([64, 96])
      expect(harness.commands.map(command => command.type)).toEqual(['begin'])

      harness.window(128, 32, 0)
      await flush()
      expect(harness.commands.map(command => command.type)).toEqual(['begin', 'cancel'])
    })

    it('does not align to a window before capture or to a window of another source', async () => {
      const harness = createHarness([create()] as VoiceRule<unknown>[])
      await wake(harness)
      harness.emit(inputCapturingEvent, { inputId: 'input-1', from: { sourceId: 'mic', frame: 80 } })
      harness.window(32, 32, 0.9)
      harness.emit(speechActivitySignal, { range: { sourceId: 'other', startFrame: 64, endFrame: 128 }, durationMs: 64, score: 0.9, discontinuity: false })
      await flush()
      expect(harness.seen).toEqual([])

      harness.window(64, 32, 0.9)
      harness.window(96, 32, 0.9)
      await flush()
      expect(countedStarts(harness)).toEqual([96])
    })

    it('rejects windows after an audio gap that follows the straddling window', async () => {
      const harness = createHarness([create()] as VoiceRule<unknown>[])
      await wake(harness)
      harness.emit(inputCapturingEvent, { inputId: 'input-1', from: { sourceId: 'mic', frame: 48 } })
      for (const start of [32, 64, 128, 160])
        harness.window(start, 32, 0.9)
      await flush()

      expect(countedStarts(harness)).toEqual([64])
    })
  })

  // Codex review on PR #2995: the Hearing playground changes its sensitivity and silence sliders while it monitors.
  it('reads a live threshold and silence limit on each window', async () => {
    const settings = { threshold: 0.95, silenceMs: 1000 }
    const harness = createHarness([createSpeechActivityRule({
      target: () => ({ sessionId: 'alice', interruptTurns: [] }),
      minSpeechMs: 32,
      preRollMs: 0,
      get threshold() { return settings.threshold },
      get silenceMs() { return settings.silenceMs },
    })] as VoiceRule<unknown>[])
    harness.window(0, 32, 0.9, { accepted: true })
    await flush()
    expect(harness.commands).toEqual([])

    settings.threshold = 0.6
    harness.window(32, 32, 0.9, { accepted: true })
    await flush()
    expect(harness.commands.map(command => command.type)).toEqual(['begin'])

    harness.emit(inputCapturingEvent, { inputId: 'input-1', from: { sourceId: 'mic', frame: 32 } })
    settings.silenceMs = 64
    harness.window(64, 32, 0)
    harness.window(96, 32, 0)
    await flush()
    expect(harness.commands.at(-1)).toEqual({ type: 'seal', inputId: 'input-1', at: { sourceId: 'mic', frame: 128 } })
  })

  it('does not begin speech that the echo gate did not accept', async () => {
    const harness = createHarness([create()] as VoiceRule<unknown>[])
    harness.window(0, 32, 0.9, { accepted: false })
    harness.window(32, 32, 0.9)
    await flush()

    expect(harness.commands).toEqual([])
  })

  it('cancels its input when silence ends speech that is too short', async () => {
    const harness = createHarness([create()] as VoiceRule<unknown>[])
    harness.window(0, 32, 0.9, { accepted: true })
    await flush()
    harness.emit(inputCapturingEvent, { inputId: 'input-1', from: { sourceId: 'mic', frame: 0 } })
    for (const start of [32, 64, 96])
      harness.window(start, 32, 0)
    await flush()

    expect(harness.commands.at(-1)).toEqual({ type: 'cancel', inputId: 'input-1', reason: 'Speech segment was too short' })
  })

  it('leaves a manual input alone', async () => {
    const harness = createHarness([create()] as VoiceRule<unknown>[])
    harness.emit(inputBegunEvent, { inputId: 'manual', sessionId: 'alice', start: { kind: 'after-silence' }, cause: 'control' })
    harness.emit(inputCapturingEvent, { inputId: 'manual', from: { sourceId: 'mic', frame: 0 } })
    for (const start of [0, 32, 64, 96, 128])
      harness.window(start, 32, start === 0 ? 0.9 : 0, { accepted: true })
    await flush()

    expect(harness.commands).toEqual([])
    expect(harness.seen).toEqual([])
  })

  it('cancels its input when automatic input is paused', async () => {
    let enabled = true
    const harness = createHarness([create({ enabled: () => enabled })] as VoiceRule<unknown>[])
    harness.window(0, 32, 0.9, { accepted: true })
    await flush()
    enabled = false
    harness.window(32, 32, 0.9)
    await flush()

    expect(harness.commands.at(-1)).toEqual({ type: 'cancel', inputId: 'input-1', reason: 'Automatic speech input is paused' })
  })

  describe('queued windows while begin is pending', () => {
    it('buffers a second accepted speech window instead of issuing a duplicate begin', async () => {
      const harness = createHarness([create()] as VoiceRule<unknown>[])
      // A preceding window puts the policy queue into draining state, so both speech windows are queued ahead of `inputBegunEvent`.
      harness.window(0, 32, 0)
      harness.window(32, 32, 0.9, { accepted: true })
      harness.window(64, 32, 0.9, { accepted: true })
      await flush()

      expect(harness.commands).toEqual([
        { type: 'begin', input: { sessionId: 'alice', interruptTurns: [], cause: 'speech', start: { kind: 'speech-onset', at: { sourceId: 'mic', frame: 32 }, preRollMs: 0 } } },
      ])
      expect(countedStarts(harness)).toEqual([32, 64])

      harness.emit(inputCapturingEvent, { inputId: 'input-1', from: { sourceId: 'mic', frame: 32 } })
      for (const start of [96, 128, 160])
        harness.window(start, 32, 0)
      await flush()

      expect(harness.commands.at(-1)).toEqual({ type: 'seal', inputId: 'input-1', at: { sourceId: 'mic', frame: 192 } })
    })

    it('buffers queued silence and low-score continuation windows so continuity does not break', async () => {
      const harness = createHarness([create()] as VoiceRule<unknown>[])
      // 0.25 is below the 0.6 onset threshold, but above the 0.18 live-input threshold.
      harness.window(0, 32, 0)
      harness.window(32, 32, 0.9, { accepted: true })
      harness.window(64, 32, 0.25)
      harness.window(96, 32, 0)
      await flush()

      expect(countedStarts(harness)).toEqual([32, 64, 96])
      expect(harness.seen.filter(event => isEvent(event, inputActivitySignal)).map(event => (event.body as { speech: boolean }).speech)).toEqual([true, true, false])

      harness.emit(inputCapturingEvent, { inputId: 'input-1', from: { sourceId: 'mic', frame: 32 } })
      harness.window(128, 32, 0)
      harness.window(160, 32, 0)
      await flush()

      expect(harness.commands.at(-1)).toEqual({ type: 'seal', inputId: 'input-1', at: { sourceId: 'mic', frame: 192 } })
    })

    it('cancels when silence queued before begun already reaches the silence limit', async () => {
      const harness = createHarness([create()] as VoiceRule<unknown>[])
      harness.window(0, 32, 0)
      harness.window(32, 32, 0.9, { accepted: true })
      harness.window(64, 32, 0)
      harness.window(96, 32, 0)
      harness.window(128, 32, 0)
      await flush()

      expect(countedStarts(harness)).toEqual([32, 64, 96, 128])
      expect(harness.commands.at(-1)).toEqual({ type: 'cancel', inputId: 'input-1', reason: 'Speech segment was too short' })
    })

    it('buffers queued windows after a wake word and aligns straddling capture on capturing', async () => {
      const harness = createHarness([create()] as VoiceRule<unknown>[])
      harness.window(0, 32, 0)
      harness.emit(speechActivitySignal, { range: { sourceId: 'mic', startFrame: 32, endFrame: 64 }, durationMs: 32, score: 0.9, discontinuity: false, accepted: true, wake: { sessionId: 'alice', interruptTurns: [] } })
      harness.window(64, 32, 0.9, { accepted: true })
      harness.window(96, 32, 0.9)
      await flush()

      expect(harness.commands.map(command => command.type)).toEqual(['begin'])
      expect(harness.seen).toEqual([])

      // Capture starts inside [64, 96), so [64, 96) aligns `activityEnd` to 96 and [96, 128) counts.
      harness.emit(inputCapturingEvent, { inputId: 'input-1', from: { sourceId: 'mic', frame: 80 } })
      for (const start of [128, 160, 192, 224])
        harness.window(start, 32, start < 160 ? 0.9 : 0)
      await flush()

      expect(countedStarts(harness)).toEqual([96, 128, 160, 192, 224])
      expect(harness.commands.at(-1)).toEqual({ type: 'seal', inputId: 'input-1', at: { sourceId: 'mic', frame: 256 } })
    })

    it('hands ownership to a newer wake-word session that preempts a pending begin', async () => {
      const events = createContext()
      const commands: VoiceCommand[] = []
      const seen: Eventa<unknown>[] = []
      let next = 0
      let currentId: string | undefined
      const policy = new VoicePolicy(events, {
        execute: (command) => {
          commands.push(command)
          if (command.type === 'begin') {
            if (currentId)
              void events.emit(inputSettledEvent, { inputId: currentId, outcome: { status: 'cancelled', reason: 'Replaced by a new input' } })
            next += 1
            currentId = `input-${next}`
            void events.emit(inputBegunEvent, { inputId: currentId, sessionId: command.input.sessionId, start: command.input.start, cause: command.input.cause })
          }
        },
      })
      policy.addRule(create() as VoiceRule<unknown>)
      events.on(inputActivitySignal, event => void seen.push(event))

      void events.emit(speechActivitySignal, { range: { sourceId: 'mic', startFrame: 0, endFrame: 32 }, durationMs: 32, score: 0, discontinuity: false })
      void events.emit(speechActivitySignal, { range: { sourceId: 'mic', startFrame: 32, endFrame: 64 }, durationMs: 32, score: 0.9, discontinuity: false, accepted: true, wake: { sessionId: 'alice', interruptTurns: [] } })
      void events.emit(speechActivitySignal, { range: { sourceId: 'mic', startFrame: 64, endFrame: 96 }, durationMs: 32, score: 0.9, discontinuity: false, accepted: true, wake: { sessionId: 'bob', interruptTurns: [] } })
      void events.emit(speechActivitySignal, { range: { sourceId: 'mic', startFrame: 96, endFrame: 128 }, durationMs: 32, score: 0.9, discontinuity: false })
      await flush()

      expect(commands.map(command => command.type)).toEqual(['begin', 'begin'])
      expect(seen).toEqual([])

      void events.emit(inputCapturingEvent, { inputId: 'input-2', from: { sourceId: 'mic', frame: 96 } })
      for (const start of [128, 160, 192, 224])
        void events.emit(speechActivitySignal, { range: { sourceId: 'mic', startFrame: start, endFrame: start + 32 }, durationMs: 32, score: start < 160 ? 0.9 : 0, discontinuity: false })
      await flush()

      expect(seen.map(event => (event.body as { inputId: string, range: { startFrame: number } }).inputId)).toEqual(['input-2', 'input-2', 'input-2', 'input-2', 'input-2'])
      expect(seen.map(event => (event.body as { range: { startFrame: number } }).range.startFrame)).toEqual([96, 128, 160, 192, 224])
      expect(commands.at(-1)).toEqual({ type: 'seal', inputId: 'input-2', at: { sourceId: 'mic', frame: 256 } })
    })

    it('keeps a pending begin across an earlier unrelated manual begun event', async () => {
      const harness = createHarness([create()] as VoiceRule<unknown>[])
      harness.window(0, 32, 0)
      harness.window(32, 32, 0.9, { accepted: true })
      harness.emit(inputBegunEvent, { inputId: 'manual', sessionId: 'alice', start: { kind: 'after-silence' }, cause: 'control' })
      harness.window(64, 32, 0.9)
      harness.emit(inputSettledEvent, { inputId: 'manual', outcome: { status: 'cancelled', reason: 'Replaced by a new input' } })
      await flush()

      expect(countedStarts(harness)).toEqual([32, 64])

      harness.emit(inputCapturingEvent, { inputId: 'input-1', from: { sourceId: 'mic', frame: 32 } })
      for (const start of [96, 128, 160])
        harness.window(start, 32, 0)
      await flush()

      expect(harness.commands.at(-1)).toEqual({ type: 'seal', inputId: 'input-1', at: { sourceId: 'mic', frame: 192 } })
    })

    // https://github.com/moeru-ai/airi/pull/3945
    // ROOT CAUSE:
    //
    // A gap dropped ownership even when playback delayed capture until after the gap.
    // Keep the wake input until the capture position identifies which windows count.
    it.each(['before', 'after'])('keeps a wake input across a gap %s begun while playback fades (PR #3945)', async (timing) => {
      const harness = createHarness([create()] as VoiceRule<unknown>[])
      harness.window(0, 32, 0)
      harness.emit(speechActivitySignal, {
        range: { sourceId: 'mic', startFrame: 32, endFrame: 64 },
        durationMs: 32,
        score: 0.9,
        discontinuity: false,
        accepted: true,
        wake: { sessionId: 'alice', interruptTurns: [{ sessionId: 'alice', turnId: 'turn' }] },
      })
      if (timing === 'after')
        await flush()
      harness.emit(speechActivitySignal, { range: { sourceId: 'mic', startFrame: 96, endFrame: 128 }, durationMs: 32, score: 0, discontinuity: true })
      harness.window(128, 32, 0.9)
      await flush()

      harness.emit(inputCapturingEvent, { inputId: 'input-1', from: { sourceId: 'mic', frame: 128 } })
      for (const start of [160, 192, 224, 256])
        harness.window(start, 32, start === 160 ? 0.9 : 0)
      await flush()

      expect(countedStarts(harness)).toEqual([128, 160, 192, 224, 256])
      expect(harness.commands.at(-1)).toEqual({ type: 'seal', inputId: 'input-1', at: { sourceId: 'mic', frame: 288 } })
    })

    // https://github.com/moeru-ai/airi/pull/3945
    // ROOT CAUSE:
    //
    // The plugin dropped the begin command, but the rule kept every later window.
    // Check the grant before the rule records a pending input.
    it('does not replay windows from a denied begin into an unrelated input (PR #3945)', async () => {
      const controller = new VoiceController({})
      const starts: number[] = []
      controller.use({ name: 'observer', setup(scope) {
        scope.rule(create())
        scope.on(inputActivitySignal, body => starts.push(body.range.startFrame))
      } })

      for (let startFrame = 0; startFrame < 1024; startFrame += 32) {
        void controller.events.emit(speechActivitySignal, {
          range: { sourceId: 'mic', startFrame, endFrame: startFrame + 32 },
          durationMs: 32,
          score: 0.9,
          discontinuity: false,
          accepted: true,
        })
      }
      void controller.events.emit(inputBegunEvent, {
        inputId: 'other',
        sessionId: 'alice',
        cause: 'speech',
        start: { kind: 'speech-onset', at: { sourceId: 'mic', frame: 0 }, preRollMs: 0 },
      })
      await flush()
      await controller.close()

      expect(starts).toEqual([])
    })

    it('abandons a pending begin on discontinuity and accepts new speech after it settles', async () => {
      const harness = createHarness([create()] as VoiceRule<unknown>[])
      harness.window(0, 32, 0)
      harness.window(32, 32, 0.9, { accepted: true })
      harness.emit(speechActivitySignal, { range: { sourceId: 'mic', startFrame: 96, endFrame: 128 }, durationMs: 32, score: 0.9, discontinuity: true, accepted: true })
      harness.window(128, 32, 0.9, { accepted: true })
      await flush()

      expect(harness.commands.map(command => command.type)).toEqual(['begin'])
      expect(harness.seen).toEqual([])

      harness.emit(inputSettledEvent, { inputId: 'input-1', outcome: { status: 'failed', stage: 'capture', error: new Error('gap') } })
      harness.window(160, 32, 0.9, { accepted: true })
      await flush()

      expect(harness.commands.map(command => command.type)).toEqual(['begin', 'begin'])
      expect(countedStarts(harness)).toEqual([160])
    })

    it('cancels a pending begin once begun arrives if automatic input was paused', async () => {
      let checks = 0
      const harness = createHarness([create({
        enabled: () => {
          checks += 1
          return checks <= 2
        },
      })] as VoiceRule<unknown>[])
      harness.window(0, 32, 0)
      harness.window(32, 32, 0.9, { accepted: true })
      harness.window(64, 32, 0.9)
      await flush()

      expect(harness.commands).toEqual([
        { type: 'begin', input: { sessionId: 'alice', interruptTurns: [], cause: 'speech', start: { kind: 'speech-onset', at: { sourceId: 'mic', frame: 32 }, preRollMs: 0 } } },
        { type: 'cancel', inputId: 'input-1', reason: 'Automatic speech input is paused' },
      ])
      expect(harness.seen).toEqual([])
    })
  })
})

describe('pause and end judgement rules', () => {
  /** Feeds activity windows of one input, as the speech activity rule emits them. */
  function activity(harness: ReturnType<typeof createHarness>, startFrame: number, endFrame: number, speech: boolean) {
    for (let frame = startFrame; frame < endFrame; frame += 32)
      harness.emit(inputActivitySignal, { inputId: 'one', range: { sourceId: 'mic', startFrame: frame, endFrame: frame + 32 }, speech, durationMs: 32 })
  }

  function open(harness: ReturnType<typeof createHarness>) {
    harness.emit(inputBegunEvent, { inputId: 'one', sessionId: 'alice', start: { kind: 'after-silence' } })
    harness.emit(inputCapturingEvent, { inputId: 'one', from: { sourceId: 'mic', frame: 0 } })
  }

  function pauses(harness: ReturnType<typeof createHarness>) {
    return harness.seen.filter(event => isEvent(event, pausedSignal)) as (Eventa<unknown> & { body: { text: string, readAt: Record<string, number> } })[]
  }

  it('reports one pause after speech, and no pause before the first speech', async () => {
    const harness = createHarness([createPauseRule({ pauseMs: 1200 })] as VoiceRule<unknown>[])
    open(harness)
    activity(harness, 0, 2000, false)
    harness.emit(inputTranscriptEvent, { inputId: 'one', text: 'what time is it' })
    activity(harness, 2000, 2512, true)
    activity(harness, 2512, 5000, false)
    await flush()

    expect(pauses(harness).map(event => event.body.text)).toEqual(['what time is it'])
  })

  it('seals on a current complete judgement and ignores a judgement after new speech', async () => {
    const harness = createHarness([createPauseRule({ pauseMs: 1200 }), createEndJudgementRule()] as VoiceRule<unknown>[])
    open(harness)
    harness.emit(inputTranscriptEvent, { inputId: 'one', text: 'remind me to' })
    activity(harness, 0, 512, true)
    activity(harness, 512, 1800, false)
    await flush()
    const stale = pauses(harness)[0]!.body.readAt

    activity(harness, 1800, 2304, true)
    harness.emit(endJudgedSignal, { inputId: 'one', result: 'complete', readAt: stale })
    await flush()
    expect(harness.commands).toEqual([])

    harness.emit(inputTranscriptEvent, { inputId: 'one', text: 'remind me to buy milk' })
    activity(harness, 2304, 3600, false)
    await flush()
    harness.emit(endJudgedSignal, { inputId: 'one', result: 'complete', readAt: pauses(harness).at(-1)!.body.readAt })
    await flush()
    expect(harness.commands).toEqual([{ type: 'seal', inputId: 'one' }])
  })

  // Replays the timing of IO trace 06e9aacc, saved on 2026-10-13. The last speech ended at 2944 ms. Three judgements
  // were cancelled while the provider republished the same text, and the 4.2 s silence limit ended the input at 7181 ms.
  it('keeps a judgement while the provider republishes the same text (trace 06e9aacc)', async () => {
    const harness = createHarness([createPauseRule({ pauseMs: 1200 }), createEndJudgementRule()] as VoiceRule<unknown>[])
    open(harness)
    harness.emit(inputTranscriptEvent, { inputId: 'one', text: 'hey airi what is the weather' })
    activity(harness, 0, 2048, false)
    activity(harness, 2048, 2240, true)
    activity(harness, 2240, 2688, false)
    activity(harness, 2688, 2944, true)
    activity(harness, 2944, 4160, false)
    await flush()
    const judged = pauses(harness).at(-1)!

    // The provider marks the text final twice during the judgement. The text does not change.
    harness.emit(inputTranscriptEvent, { inputId: 'one', text: 'hey airi what is the weather' })
    activity(harness, 4160, 4704, false)
    harness.emit(inputTranscriptEvent, { inputId: 'one', text: 'hey airi what is the weather' })
    harness.emit(endJudgedSignal, { inputId: 'one', result: 'complete', readAt: judged.body.readAt })
    await flush()

    expect(harness.commands).toEqual([{ type: 'seal', inputId: 'one' }])
    // The judgement started 1.2 s after the last speech, about 3 s before the silence limit.
    expect(judged.body.text).toBe('hey airi what is the weather')
  })

  it('forgets an input after it settles', async () => {
    const harness = createHarness([createEndJudgementRule()] as VoiceRule<unknown>[])
    open(harness)
    await flush()
    const readAt = harness.policy.revisions('one')
    harness.emit(inputSettledEvent, { inputId: 'one', outcome: { status: 'cancelled', reason: 'done' } })
    harness.emit(endJudgedSignal, { inputId: 'one', result: 'complete', readAt })
    await flush()

    expect(harness.commands).toEqual([])
    expect(harness.policy.revisions('one')).toEqual({})
  })
})
