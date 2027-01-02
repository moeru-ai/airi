import type { AudioRange, Position } from '@proj-airi/pipelines-audio'

import type { BeginSpeechInput } from '../input/types'
import type { TurnRef } from '../turn'
import type { Emission, RuleStep, VoiceCommand, VoiceRule } from './types'

import { emission, isEvent } from './engine'
import {
  endJudgedSignal,
  inputActivitySignal,
  inputBegunEvent,
  inputCapturingEvent,
  inputFinalizingEvent,
  inputSettledEvent,
  inputTranscriptEvent,
  pausedSignal,
  speechActivitySignal,
} from './events'

/** The input that a rule follows. `from` is its first frame, known at a speech onset or when capture starts. */
interface TrackedInput {
  readonly inputId: string
  readonly sessionId: string
  readonly from?: Position
}

/** The VAD score that begins speech when the options set no `threshold`. A live input keeps speech at 30 percent of it. */
export const DEFAULT_SPEECH_THRESHOLD = 0.6

/**
 * Options are read on each window, not once, so a host setting with a getter applies at once.
 * Do not spread these options into a new object, because spreading reads each getter once.
 */
export interface SpeechActivityRuleOptions {
  /** @default 0.6. A live input uses 30 percent of this score to keep speech active. */
  readonly threshold?: number
  /** @default 300. Shorter speech is discarded when silence ends an input. */
  readonly minSpeechMs?: number
  /** This much silence ends an input that this rule began. A function is read on each window. @default 1200 */
  readonly silenceMs?: number | (() => number)
  /** @default 360. Speech onset keeps this much audio before the detected window. */
  readonly preRollMs?: number
  /** The session and turns for speech without a wake word. Undefined starts no input, for example in wake word mode. */
  readonly target: () => { sessionId: string, interruptTurns: readonly TurnRef[] } | undefined
  /** A false value cancels the input that this rule began and starts no new input. */
  readonly enabled?: () => boolean
}

/** One VAD window after the threshold decided whether it is speech. */
interface ActivityWindow {
  readonly range: AudioRange
  readonly durationMs: number
  readonly speech: boolean
}

/** The input that this rule began, and its counters. */
interface OwnedInput {
  readonly inputId: string
  readonly sessionId: string
  readonly speechMs: number
  readonly silenceMs: number
  /**
   * The next counted window must continue from this frame. It is the end of the last counted window, or the end of the
   * straddling window. A speech onset sets it to its first frame. After a wake, it is undefined until one of these
   * windows arrives.
   */
  readonly activityEnd?: number
  /**
   * Windows that arrived before the first frame was known. After a wake, capture starts after playback silence, and
   * VAD windows can arrive before the `capturing` event. They are counted when it arrives.
   */
  readonly waiting: readonly ActivityWindow[]
}

/** A begin command that waits for its `begun` event. */
interface PendingBegin {
  readonly cause: 'speech' | 'wake-word'
  readonly sessionId: string
  readonly start: BeginSpeechInput['start']
  /** Windows that belong to this input and arrived before its `begun` event. */
  readonly waiting: readonly ActivityWindow[]
  /**
   * - `pending`: this rule still owns the input once its `begun` event arrives.
   * - `abandoned`: an audio gap broke continuity before `begun` arrived.
   * - `cancelling`: automatic speech input paused before `begun` arrived.
   * - `superseded`: a newer begin from this rule replaced this input in the controller.
   */
  readonly status: 'pending' | 'abandoned' | 'cancelling' | 'superseded'
  readonly cancelReason?: string
}

interface SpeechActivityState {
  /** The active input of the controller. A manual input is active too, and this rule then does nothing. */
  readonly active?: TrackedInput
  readonly owned?: OwnedInput
  /** Begin commands that wait for their `begun` events, in command order. */
  readonly pending?: readonly PendingBegin[]
}

/** The result of counting windows for the owned input. `owned` is undefined after a seal or cancel. */
interface CountResult {
  readonly owned?: OwnedInput
  readonly emit: readonly Emission[]
  readonly commands: readonly VoiceCommand[]
}

function matchesPendingBegin(
  event: { readonly sessionId: string, readonly start: BeginSpeechInput['start'], readonly cause?: string },
  pending: PendingBegin,
): boolean {
  if (event.cause !== pending.cause || event.sessionId !== pending.sessionId || event.start.kind !== pending.start.kind)
    return false
  if (event.start.kind === 'speech-onset' && pending.start.kind === 'speech-onset')
    return event.start.at.sourceId === pending.start.at.sourceId && event.start.at.frame === pending.start.at.frame
  return true
}

/**
 * Turns VAD windows into input commands.
 *
 * - Speech above `threshold`, or a wake word for another session, begins an input when the echo gate accepted it.
 * - For its own input, a window counts only when it is inside the input and continues the last counted window.
 *   Each counted window becomes an `input-activity` signal. The pause and speaker rules read that signal.
 * - A straddling window is not counted, because it contains audio from before capture. Counting starts at its end.
 * - Silence of `silenceMs` seals the input, or cancels it when it has less than `minSpeechMs` of speech.
 * - A manual input owns its interval. The rule ignores windows while another input is active.
 */
export function createSpeechActivityRule(options: SpeechActivityRuleOptions): VoiceRule<SpeechActivityState> {
  return {
    name: 'speech-activity',
    initial: () => ({}),
    reduce(state, event, context): RuleStep<SpeechActivityState> {
      if (isEvent(event, inputBegunEvent)) {
        const { inputId, sessionId, start } = event.body
        const from = start.kind === 'speech-onset' ? start.at : undefined
        const active: TrackedInput = { inputId, sessionId, from }
        const pending = state.pending ?? []
        const matchIndex = pending.findIndex(item => matchesPendingBegin(event.body, item))
        if (matchIndex < 0)
          return { state: { ...state, active, owned: undefined } }

        const matched = pending[matchIndex]
        const remaining = pending.slice(matchIndex + 1)
        const nextPending = remaining.length > 0 ? remaining : undefined

        if (matched.status === 'cancelling') {
          return {
            state: { active, pending: nextPending },
            commands: [{ type: 'cancel', inputId, reason: matched.cancelReason ?? 'Automatic speech input is paused' }],
          }
        }
        if (matched.status !== 'pending')
          return { state: { active, pending: nextPending } }

        // The rule began this input. Replay any windows buffered while `begun` was queued.
        const owned: OwnedInput = { inputId, sessionId, speechMs: 0, silenceMs: 0, activityEnd: from?.frame, waiting: [] }
        if (!from)
          return { state: { active, owned: { ...owned, waiting: matched.waiting }, pending: nextPending } }
        const counted = count(owned, from, matched.waiting)
        return { state: { active, owned: counted.owned, pending: nextPending }, emit: counted.emit, commands: counted.commands }
      }
      if (isEvent(event, inputCapturingEvent)) {
        if (state.active?.inputId !== event.body.inputId)
          return { state }
        const active = { ...state.active, from: event.body.from }
        if (!state.owned || state.owned.activityEnd !== undefined)
          return { state: { ...state, active } }
        // The first frame is known now. Count the windows that arrived before it.
        const counted = count({ ...state.owned, waiting: [] }, event.body.from, state.owned.waiting)
        return { state: { ...state, active, owned: counted.owned }, emit: counted.emit, commands: counted.commands }
      }
      // A finalizing input no longer accepts audio, and the controller can begin the next input.
      if (isEvent(event, inputFinalizingEvent) || isEvent(event, inputSettledEvent)) {
        if (state.active?.inputId !== event.body.inputId && state.owned?.inputId !== event.body.inputId)
          return { state }
        return { state: { ...state, active: state.active?.inputId === event.body.inputId ? undefined : state.active, owned: state.owned?.inputId === event.body.inputId ? undefined : state.owned } }
      }
      if (!isEvent(event, speechActivitySignal))
        return { state }

      const { range, durationMs, score, discontinuity, accepted, wake } = event.body
      const latestPending = state.pending?.at(-1)

      if (state.pending && latestPending) {
        if (latestPending.status !== 'pending')
          return { state }
        if (discontinuity && latestPending.start.kind === 'speech-onset')
          return { state: { ...state, pending: [...state.pending.slice(0, -1), { ...latestPending, status: 'abandoned' }] } }
        if (options.enabled && !options.enabled())
          return { state: { ...state, pending: [...state.pending.slice(0, -1), { ...latestPending, status: 'cancelling', cancelReason: 'Automatic speech input is paused' }] } }
      }

      // Only a gap inside capture fails the input. A wake input can still await playback silence.
      const owned = discontinuity && state.active?.from ? undefined : state.owned
      if (!latestPending && state.active && state.active.inputId !== owned?.inputId)
        return { state: { ...state, owned } }

      if (!latestPending && options.enabled && !options.enabled()) {
        const commands: VoiceCommand[] = owned ? [{ type: 'cancel', inputId: owned.inputId, reason: 'Automatic speech input is paused' }] : []
        return { state: { ...state, owned: undefined }, commands }
      }

      const currentSessionId = latestPending?.sessionId ?? owned?.sessionId
      const hasOwned = Boolean(latestPending || owned)
      const threshold = options.threshold ?? DEFAULT_SPEECH_THRESHOLD
      const speech = score >= (hasOwned ? threshold * 0.3 : threshold)
      if ((wake && wake.sessionId !== currentSessionId) || (!hasOwned && speech)) {
        if (!accepted || context.canBeginInput === false)
          return { state: { ...state, owned } }
        const target = wake ?? options.target()
        if (!target)
          return { state: { ...state, owned } }

        const cause = wake ? 'wake-word' as const : 'speech' as const
        const start: BeginSpeechInput['start'] = wake
          ? { kind: 'after-silence' }
          : { kind: 'speech-onset', at: { sourceId: range.sourceId, frame: range.startFrame }, preRollMs: options.preRollMs ?? 360 }
        const input: BeginSpeechInput = {
          sessionId: target.sessionId,
          interruptTurns: target.interruptTurns,
          cause,
          start,
        }
        const superseded = state.pending?.map(item => item.status === 'pending' ? { ...item, status: 'superseded' as const } : item) ?? []
        const nextPending: PendingBegin = {
          cause,
          sessionId: target.sessionId,
          start,
          waiting: wake ? [] : [{ speech, durationMs, range }],
          status: 'pending',
        }
        return { state: { ...state, owned: undefined, pending: [...superseded, nextPending] }, commands: [{ type: 'begin', input }] }
      }

      const window: ActivityWindow = { range, durationMs, speech }
      if (state.pending && latestPending)
        return { state: { ...state, pending: [...state.pending.slice(0, -1), { ...latestPending, waiting: [...latestPending.waiting, window] }] } }

      if (!owned || !state.active)
        return { state: { ...state, owned } }

      if (!state.active.from)
        return { state: { ...state, owned: { ...owned, waiting: [...owned.waiting, window] } } }
      const counted = count(owned, state.active.from, [window])
      return { state: { ...state, owned: counted.owned }, emit: counted.emit, commands: counted.commands }
    },
  }

  /** Counts windows in order. Silence of the limit seals or cancels the input, and later windows are dropped. */
  function count(start: OwnedInput, from: Position, windows: readonly ActivityWindow[]): CountResult {
    const emit: Emission[] = []
    let owned = start
    for (const { range, durationMs, speech } of windows) {
      // Capture starts at an audio block, and a block can start inside a VAD window. Without this alignment, the next
      // window looks like it follows an audio gap, and the input never ends.
      const straddling = range.sourceId === from.sourceId && range.startFrame < from.frame && range.endFrame > from.frame
      if (owned.activityEnd === undefined && straddling) {
        owned = { ...owned, activityEnd: range.endFrame }
        continue
      }

      const activityEnd = owned.activityEnd ?? from.frame
      // A window counts when it is inside the input and continues from `activityEnd` without an audio gap.
      const inside = range.sourceId === from.sourceId && range.startFrame >= from.frame
      if (!inside || range.endFrame <= activityEnd || range.startFrame > activityEnd)
        continue

      emit.push(emission(inputActivitySignal, { inputId: owned.inputId, range, speech, durationMs }))
      owned = { ...owned, speechMs: owned.speechMs + (speech ? durationMs : 0), silenceMs: speech ? 0 : owned.silenceMs + durationMs, activityEnd: range.endFrame }
      const limit = typeof options.silenceMs === 'function' ? options.silenceMs() : options.silenceMs ?? 1200
      if (owned.silenceMs < limit)
        continue

      const command: VoiceCommand = owned.speechMs < (options.minSpeechMs ?? 300)
        ? { type: 'cancel', inputId: owned.inputId, reason: 'Speech segment was too short' }
        : { type: 'seal', inputId: owned.inputId, at: { sourceId: range.sourceId, frame: range.endFrame } }
      return { owned: undefined, emit, commands: [command] }
    }
    return { owned, emit, commands: [] }
  }
}

export interface PauseRuleOptions {
  /** Silence after the last speech that counts as a pause. Shorter pauses are breaths between words. @default 1200 */
  readonly pauseMs?: number
}

interface PauseState {
  readonly inputs: ReadonlyMap<string, { readonly sessionId: string, readonly text: string, readonly spoke: boolean, readonly pausedMs: number, readonly reported?: string }>
}

/**
 * Emits `paused` when the speaker of an input stops after speech.
 *
 * Silence before the first speech is the wait after a wake word, not a pause. Each pause reports one state of the
 * transcript once. New text during the same pause reports again, because a judgement of the old text is stale.
 */
export function createPauseRule(options: PauseRuleOptions = {}): VoiceRule<PauseState> {
  const pauseMs = options.pauseMs ?? 1200

  return {
    name: 'pause',
    initial: () => ({ inputs: new Map() }),
    reduce(state, event, context): RuleStep<PauseState> {
      const inputs = new Map(state.inputs)
      if (isEvent(event, inputBegunEvent)) {
        inputs.set(event.body.inputId, { sessionId: event.body.sessionId, text: '', spoke: false, pausedMs: 0 })
        return { state: { inputs } }
      }
      if (isEvent(event, inputSettledEvent) || isEvent(event, inputFinalizingEvent)) {
        inputs.delete(event.body.inputId)
        return { state: { inputs } }
      }
      if (isEvent(event, inputTranscriptEvent)) {
        const input = inputs.get(event.body.inputId)
        if (input)
          inputs.set(event.body.inputId, { ...input, text: event.body.text })
        return { state: { inputs } }
      }
      if (!isEvent(event, inputActivitySignal))
        return { state }

      const { inputId, speech, durationMs } = event.body
      const input = inputs.get(inputId)
      if (!input)
        return { state }
      if (speech) {
        inputs.set(inputId, { ...input, spoke: true, pausedMs: 0 })
        return { state: { inputs } }
      }

      const pausedMs = input.pausedMs + durationMs
      const text = input.text.trim()
      const revisions = context.revisions(inputId)
      // One report for each state of speech and text. A new speech segment changes the activity revision.
      const key = JSON.stringify([text, revisions[inputActivitySignal.id] ?? 0])
      if (!input.spoke || pausedMs < pauseMs || !text || key === input.reported) {
        inputs.set(inputId, { ...input, pausedMs })
        return { state: { inputs } }
      }

      inputs.set(inputId, { ...input, pausedMs, reported: key })
      return { state: { inputs }, emit: [emission(pausedSignal, { inputId, sessionId: input.sessionId, text, readAt: revisions })] }
    },
  }
}

/** Seals an input when a model judged it complete and nothing that the judgement read has changed since. */
export function createEndJudgementRule(): VoiceRule<{ readonly capturing: ReadonlySet<string> }> {
  return {
    name: 'end-judgement',
    initial: () => ({ capturing: new Set() }),
    reduce(state, event, context) {
      if (isEvent(event, inputCapturingEvent))
        return { state: { capturing: new Set(state.capturing).add(event.body.inputId) } }
      if (isEvent(event, inputFinalizingEvent) || isEvent(event, inputSettledEvent)) {
        const capturing = new Set(state.capturing)
        capturing.delete(event.body.inputId)
        return { state: { capturing } }
      }
      if (!isEvent(event, endJudgedSignal))
        return { state }

      const { inputId, result, readAt } = event.body
      if (result !== 'complete' || !state.capturing.has(inputId) || !context.isCurrent(inputId, readAt))
        return { state }
      return { state, commands: [{ type: 'seal', inputId }] }
    },
  }
}
