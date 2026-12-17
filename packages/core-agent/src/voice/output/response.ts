import type { AudioPlayback, IntentHandle, PcmBlock, PlaybackGroup, PlaybackItem, PlaybackReceipt, SpeechPipelineEvents, SpeechPipelineOptions, TtsRequest } from '@proj-airi/pipelines-audio'
import type { Outcome } from '@proj-airi/stream-kit'

import type { TurnRef } from '../turn'
import type { Emoticon } from './speech-transformation/emoticon'

import { createSpeechPipeline, formatAct, normalizeActPayload, tokenAct } from '@proj-airi/pipelines-audio'
import { createPushStream } from '@proj-airi/stream-kit'
import { Semaphore } from 'es-toolkit'
import { nanoid } from 'nanoid/non-secure'

import { errorFromCause, errorMessageFromValue } from '../../utils/error'
import { toSpeechText } from './speech-transformation'
import { findEmoticons } from './speech-transformation/emoticon'
import { MarkdownSegmenter } from './speech-transformation/segmenter'

/** Each synthesized part carries optional display text. Audio ownership transfers to playback. */
export interface SpeechAudio {
  readonly audio: Blob | ReadableStream<PcmBlock>
  // REVIEW: I am wondering, is text enough here?
  // Should we consider more richtext friendly design
  // or consider more structural design here?
  readonly text?: string
}

/**
 * One scheduled audio part. Pipeline synthesis reuses the TTS request segment ID.
 * Tracing can therefore join synthesis and playback of the same text.
 */
export interface SpeechClip {
  readonly id: string
  readonly text: string
}

/** A stopped or failed clip carries the producer or response abort reason when one exists. */
export interface SpeechClipEnd {
  readonly status: 'ended' | 'stopped' | 'failed'
  readonly reason?: string
}

/** Provider settings are selected once when a response opens. */
export type SpeechOutput = {
  readonly playback: AudioPlayback
  readonly onSpecial?: (special: string) => void
  /** Runs when the first audio of a clip is scheduled. */
  readonly onPlaybackStart?: (clip: SpeechClip) => void
  /** Runs once for each started clip after playback ends, stops, or fails. */
  readonly onPlaybackEnd?: (clip: SpeechClip, end: SpeechClipEnd) => void
  /** BCP 47 code of the voice. The words around a formula or a price select its language first. */
  readonly language?: string
} & ({
  /** The provider synthesizes each text segment. A PCM stream starts playback before the segment audio is complete. */
  readonly synthesize: SpeechPipelineOptions<SpeechAudio['audio']>['tts']
} | {
  /** The provider consumes text and emits audio parts concurrently. Its adapter owns decoding and source coordinates. */
  readonly stream: (text: ReadableStream<string>, signal: AbortSignal) => Promise<ReadableStream<SpeechAudio>>
})

/**
 * Marks where a special token or a flush occurs in the streamed text, so that markdown conversion keeps its position.
 * It is a Unicode private use character. Model text does not contain it, and producer text is stripped of it.
 */
const controlMarker = '\uE000'

/** The synthesis requests that one speech stream runs at the same time. A streamed segment holds its slot until its audio ends. */
const SYNTHESIS_SLOTS = 4

/** Callbacks of {@link holdStreamedAudio}. */
interface StreamedAudioHooks {
  /** Frees the synthesis slot. It runs once. */
  release: () => void
  /** Runs at the first block, when the segment has audio. */
  onAudio: () => void
  /** Runs when the source fails without an abort. `hadAudio` tells whether a block arrived before the failure. */
  onError: (cause: unknown, hadAudio: boolean) => void
}

/**
 * Holds a synthesis slot while playback reads a streamed segment, and ends the segment early when its source fails.
 *
 * A server can send the response headers before it finishes synthesis, so the slot stays held until the body ends.
 * When a body fails after some audio, the played part stays and the next segments still play.
 */
function holdStreamedAudio(audio: ReadableStream<PcmBlock>, signal: AbortSignal, hooks: StreamedAudioHooks): ReadableStream<PcmBlock> {
  const reader = audio.getReader()
  let released = false
  let hadAudio = false
  const end = () => {
    if (released)
      return
    released = true
    signal.removeEventListener('abort', end)
    hooks.release()
  }
  // Playback can discard a stream without reading it. The abort of the response then frees the slot.
  signal.addEventListener('abort', end, { once: true })
  if (signal.aborted)
    end()
  return new ReadableStream<PcmBlock>({
    async pull(controller) {
      try {
        const result = await reader.read()
        if (result.done) {
          end()
          controller.close()
          return
        }
        if (!hadAudio) {
          hadAudio = true
          hooks.onAudio()
        }
        controller.enqueue(result.value)
      }
      catch (cause) {
        end()
        if (!signal.aborted)
          hooks.onError(cause, hadAudio)
        controller.close()
      }
    },
    cancel(reason) {
      end()
      return reader.cancel(reason).catch(() => {})
    },
  })
}

/**
 * What happens to the speech of one response, in order. Output plugins receive these events.
 *
 * `segmentId` joins the synthesis and the playback of one text segment. A streaming provider has no text segments:
 * its whole stream is one `tts-request`, and each audio part that it returns plays with its own ID.
 */
export type SpeechOutputEvent
  = | {
    /** Synthesis of one text segment starts. */
    readonly type: 'tts-request'
    readonly segmentId: string
    readonly text: string
    /** The chunker boundary that ended the segment. A streaming provider has none. */
    readonly reason?: TtsRequest['reason']
  }
  | {
    /** Synthesis of one text segment ends. `no-audio` means that the provider returned nothing, for example muted speech. */
    readonly type: 'tts-result'
    readonly segmentId: string
    readonly status: 'audio' | 'no-audio' | 'cancelled' | 'failed'
    readonly error?: Error
  }
  | {
    /** The first audio of a segment is scheduled on the playback clock. */
    readonly type: 'playback-start'
    readonly segmentId: string
    readonly text: string
  }
  | {
    /** A started segment ends, stops, or fails. A stop carries the abort reason of the producer or the response. */
    readonly type: 'playback-end'
    readonly segmentId: string
    readonly text: string
    readonly status: SpeechClipEnd['status']
    readonly reason?: string
  }
  | {
    /**
     * Playback reaches a special token, for example an expression marker. The chunker orders it after the audio
     * before it. A streaming provider has no segments, so its special tokens arrive when the text is written.
     */
    readonly type: 'token-special'
    readonly segmentId?: string
    readonly special: string
  }

type SpeechControl = { readonly type: 'special', readonly value: string } | { readonly type: 'flush' }

/** True for an ACT token that selects an emotion. Its emotion has priority over the emoticons of the same segment. */
function selectsEmotion(control: SpeechControl): boolean {
  if (control.type !== 'special')
    return false
  const act = tokenAct().parse(control.value)
  return act !== undefined && normalizeActPayload(act.payload).emotion !== undefined
}

/**
 * Returns where the sentence that contains `index` starts its words, after line breaks and block markers such as a
 * list bullet. A control marker before a block marker would make the block parse as text.
 */
function sentenceStart(source: string, index: number): number {
  let start = 0
  for (const end of source.slice(0, index).matchAll(/[.!?]\s|[。！？\n]/g))
    start = end.index + end[0].length
  return start + /^(?:\s|[-*+>]\s|#{1,6}\s|\d+[.)]\s)*/.exec(source.slice(start, index))![0].length
}

/**
 * Removes the emoticons of one segment, so TTS does not read their symbols, and sends their emotion as an ACT token,
 * so the avatar shows it as for a model token.
 *
 * The token goes before the first word of the sentence. A control in a sentence splits it into two TTS requests, and
 * the avatar then shows the emotion while the sentence plays. A sentence with several emoticons sends the strongest.
 * The model can also select an emotion with an ACT token. That token is the deliberate choice, so a segment with one
 * keeps it, and its emoticons only leave the text.
 */
function withEmoticonControls(source: string, controls: SpeechControl[]): { segment: string, controls: SpeechControl[] } {
  const emoticons = findEmoticons(source)
  if (emoticons.length === 0)
    return { segment: source, controls }

  // TODO: Send the emotion to the TTS request when the voice model supports emotion or style markup.
  // Mark the support on each model in its provider definition, because models of one provider differ.
  const emotions = new Map<number, Emoticon>()
  if (!controls.some(selectsEmotion)) {
    for (const emoticon of emoticons) {
      const start = sentenceStart(source, emoticon.start)
      const strongest = emotions.get(start)
      if (!strongest || emoticon.intensity > strongest.intensity)
        emotions.set(start, emoticon)
    }
  }

  const merged: SpeechControl[] = []
  let segment = ''
  let index = 0
  while (index < source.length) {
    const emotion = emotions.get(index)
    if (emotion) {
      segment += controlMarker
      merged.push({ type: 'special', value: formatAct({ emotion: { name: emotion.emotion, intensity: emotion.intensity } }) })
      emotions.delete(index)
    }
    const emoticon = emoticons.find(found => found.start === index)
    if (emoticon) {
      index = emoticon.end
      // `Aww :( okay` reads as `Aww okay`, with one space.
      if (/\s$/.test(segment) && source[index] === ' ')
        index++
      continue
    }
    // The controls of the source keep their order. Each marker takes the next one.
    if (source[index] === controlMarker)
      merged.push(controls.shift()!)
    segment += source[index]
    index++
  }
  return { segment, controls: [...merged, ...controls] }
}

// REVIEW: this doesn't look like the native Speech Stream, i'd rather to believe this is
// naive wrapper and design for speech without much abstraction
/** One producer owns its text, synthesis, queued audio, and cancellation within a response. */
export class SpeechStream {
  private readonly abort = new AbortController()
  private readonly completion = Promise.withResolvers<Outcome>()

  private intent: IntentHandle | undefined

  private text: ReturnType<typeof createPushStream<string>> | undefined
  private outputReader: ReadableStreamDefaultReader<SpeechAudio> | undefined

  private started = false
  private sealed = false
  private settled = false

  private timer: ReturnType<typeof setTimeout> | undefined
  /** Holds the text after the last safe end of the streamed markdown. A control marker holds the place of a control. */
  private readonly segmenter = new MarkdownSegmenter()
  /** Controls whose markers are still in the segmenter, in order. */
  private readonly controls: SpeechControl[] = []
  /** The spoken text of the last segment, for the language of a formula that starts the next one. */
  private spoken = ''
  /** Whether any segment got audio, and the first synthesis error. A reply fails only when no segment got audio. */
  private synthesized = false
  private synthesisError: Error | undefined
  readonly signal = this.abort.signal
  readonly done = this.completion.promise

  constructor(readonly response: VoiceResponse, readonly purpose: string, private readonly output: SpeechOutput) {}

  /** The response registers this stream before it starts synthesis or playback. Setup errors settle `done`. */
  start(previous: Promise<unknown>, deadlineMs?: number) {
    if (this.started)
      throw new Error('Speech stream already started')

    this.started = true

    try {
      this.startProvider(previous, deadlineMs)
    }
    catch (cause) {
      this.fail(errorFromCause(cause, 'Speech stream setup failed'))
    }
  }

  private startProvider(previous: Promise<unknown>, deadlineMs?: number) {
    if (deadlineMs !== undefined)
      this.timer = setTimeout(() => this.cancel('Speech deadline ended'), deadlineMs)

    const { output, response } = this
    if ('stream' in output) {
      this.text = createPushStream<string>()
      void this.playStream(previous, output.stream)
      return
    }

    const listeners = {
      start: new Set<SpeechPipelineEvents<SpeechAudio['audio']>['onPlaybackStart']>(),
      end: new Set<SpeechPipelineEvents<SpeechAudio['audio']>['onPlaybackEnd']>(),
      interrupt: new Set<SpeechPipelineEvents<SpeechAudio['audio']>['onPlaybackInterrupt']>(),
    }
    const pending = new Set<PlaybackItem<SpeechAudio['audio']>>()

    const slots = new Semaphore(SYNTHESIS_SLOTS)
    const pipeline = createSpeechPipeline<SpeechAudio['audio']>({
      ttsMaxConcurrent: SYNTHESIS_SLOTS,
      tts: async (request, signal) => {
        const { segmentId } = request
        response.emit({ type: 'tts-request', segmentId, text: request.text, reason: request.reason })
        const synthesisSignal = AbortSignal.any([signal, this.signal, response.signal])
        await slots.acquire()
        let held = false
        try {
          const audio = await output.synthesize(request, synthesisSignal)
          const aborted = signal.aborted || this.signal.aborted || response.signal.aborted
          response.emit({ type: 'tts-result', segmentId, status: aborted ? 'cancelled' : audio ? 'audio' : 'no-audio' })
          if (aborted && audio instanceof ReadableStream)
            void audio.cancel('Speech synthesis cancelled').catch(() => {})
          if (aborted || !(audio instanceof ReadableStream)) {
            if (!aborted && audio)
              this.synthesized = true
            return aborted ? null : audio
          }
          held = true
          // A streamed segment has audio only when its first block arrives. A body can fail before that.
          return holdStreamedAudio(audio, synthesisSignal, {
            release: () => slots.release(),
            onAudio: () => {
              this.synthesized = true
            },
            onError: (cause, hadAudio) => {
              const error = errorFromCause(cause, 'Streamed speech failed')
              console.warn('[VoiceResponse] Streamed speech failed, ending one segment early:', error.message)
              if (!hadAudio)
                this.synthesisError ??= error
            },
          })
        }
        catch (cause) {
          const error = errorFromCause(cause, 'Speech synthesis failed')
          // A provider rejects when its signal aborts. A stop or an interruption is a cancellation, not a failure.
          const aborted = signal.aborted || this.signal.aborted || response.signal.aborted
          if (aborted) {
            response.emit({ type: 'tts-result', segmentId, status: 'cancelled' })
            return null
          }

          // NOTICE:
          // Skip a single failed segment (e.g. rate limit or timeout) so subsequent segments still play.
          // Root cause: calling this.fail(error) aborts this.signal and cancels the entire speech stream and playback queue.
          // Source: https://github.com/moeru-ai/airi/issues/3540
          // Removal condition: speech pipeline provides per-segment retry and degradation policies.
          response.emit({ type: 'tts-result', segmentId, status: 'failed', error })
          console.warn('[VoiceResponse] Speech synthesis failed, skipping one segment:', error.message)
          this.synthesisError ??= error
          return null
        }
        finally {
          if (!held)
            slots.release()
        }
      },
      playback: {
        schedule: (item) => {
          pending.add(item)
          const clip = { id: item.segmentId, text: item.text }
          let started = false
          void Promise.race([previous, this.done])
            .then(async () => {
              if (this.signal.aborted || response.signal.aborted)
                return 'stopped' as const

              return response.playback.enqueue({
                id: item.id,
                audio: item.audio,
                signal: this.signal,
                onStart: () => {
                  started = true
                  listeners.start.forEach(listener => listener({ item, startedAt: Date.now() }))
                  response.emit({ type: 'playback-start', segmentId: clip.id, text: clip.text })
                  output.onPlaybackStart?.(clip)
                },
              })
            })
            .then((result) => {
              if (started) {
                const end = this.clipEnd(result)
                response.emit({ type: 'playback-end', segmentId: clip.id, text: clip.text, ...end })
                output.onPlaybackEnd?.(clip, end)
              }

              if (!pending.delete(item))
                return

              if (result === 'ended')
                listeners.end.forEach(listener => listener({ item, endedAt: Date.now() }))
              else
                listeners.interrupt.forEach(listener => listener({ item, interruptedAt: Date.now(), reason: result }))

              // REVIEW: can we have more manage-able error handling
              // across our pipelines?
              if (result === 'failed')
                this.fail(new Error('Speech playback failed'))
            // REVIEW: must we do this here?
            }, cause => this.fail(errorFromCause(cause, 'Speech playback failed')))
        },
        stopByIntent: (_id, reason) => {
          for (const item of pending)
            listeners.interrupt.forEach(listener => listener({ item, interruptedAt: Date.now(), reason }))
          pending.clear()
        },
        stopAll: reason => this.cancel(reason),
        stopByOwner: (_id, reason) => this.cancel(reason),
        onStart: (listener) => { listeners.start.add(listener) },
        onEnd: (listener) => { listeners.end.add(listener) },
        onInterrupt: (listener) => { listeners.interrupt.add(listener) },
        // NOTICE:
        // The pipeline requires an onReject callback, but this adapter accepts every item.
        // Playback failures arrive through the enqueue receipt above.
        // Remove this callback when the playback adapter makes onReject optional.
        onReject: () => {},
      },
    })

    pipeline.on('onSpecial', (segment) => {
      if (!segment.special)
        return
      response.emit({ type: 'token-special', segmentId: segment.segmentId, special: segment.special })
      output.onSpecial?.(segment.special)
    })
    pipeline.on('onIntentEnd', () => {
      if (this.synthesisError && !this.synthesized)
        this.fail(this.synthesisError)
      else
        this.settle({ status: 'finished', value: undefined })
    })

    this.intent = pipeline.openIntent({ turnId: response.turn.turnId, ownerId: response.turn.sessionId })
  }

  /** Triggering workflow: VoiceController response → provider text stream → reserved playback slot → producer completion. */
  private async playStream(previous: Promise<unknown>, synthesize: Extract<SpeechOutput, { stream: unknown }>['stream']) {
    const requestId = nanoid()
    this.response.emit({ type: 'tts-request', segmentId: requestId, text: '' })
    try {
      let audio: ReadableStream<SpeechAudio>
      try {
        audio = await synthesize(this.text!.stream, AbortSignal.any([this.signal, this.response.signal]))
      }
      catch (cause) {
        const error = errorFromCause(cause, 'Streaming speech failed')
        const aborted = this.signal.aborted || this.response.signal.aborted
        this.response.emit(aborted ? { type: 'tts-result', segmentId: requestId, status: 'cancelled' } : { type: 'tts-result', segmentId: requestId, status: 'failed', error })
        throw error
      }
      this.response.emit({ type: 'tts-result', segmentId: requestId, status: this.signal.aborted || this.response.signal.aborted ? 'cancelled' : 'audio' })
      await Promise.race([previous, this.done])
      if (this.signal.aborted || this.response.signal.aborted) {
        await audio.cancel('Speech producer closed')
        return
      }

      this.outputReader = audio.getReader()
      const playing: Promise<void>[] = []
      while (!this.signal.aborted && !this.response.signal.aborted) {
        const result = await this.outputReader.read()
        if (result.done)
          break

        const part = result.value
        const clip = { id: nanoid(), text: part.text ?? '' }
        let started = false
        playing.push(this.response.playback.enqueue({
          id: clip.id,
          audio: part.audio,
          signal: this.signal,
          onStart: () => {
            started = true
            this.response.emit({ type: 'playback-start', segmentId: clip.id, text: clip.text })
            this.output.onPlaybackStart?.(clip)
          },
        }).then((status) => {
          if (started) {
            const end = this.clipEnd(status)
            this.response.emit({ type: 'playback-end', segmentId: clip.id, text: clip.text, ...end })
            this.output.onPlaybackEnd?.(clip, end)
          }
          if (status === 'failed')
            this.fail(new Error('Speech playback failed'))
        }))
      }
      if (!this.sealed)
        throw new Error('Speech provider completed before text input ended')

      await Promise.all(playing)
      this.settle({ status: 'finished', value: undefined })
    }
    catch (cause) {
      this.fail(errorFromCause(cause, 'Streaming speech failed'))
    }
    finally {
      this.outputReader?.releaseLock()
      this.outputReader = undefined
    }
  }

  private clipEnd(status: SpeechClipEnd['status']): SpeechClipEnd {
    if (status === 'ended')
      return { status }

    // The producer signal aborts first for its own cancellation. Response interruption covers every producer.
    const signal = this.signal.aborted ? this.signal : this.response.signal
    return signal.aborted ? { status, reason: errorMessageFromValue(signal.reason) } : { status }
  }

  // Text streams to TTS by segments, so an answer starts to speak after its first sentence. The segmenter ends a segment
  // only where markdown parses alone: a formula, a code block, or a link that is still open waits for its end.

  /** Special tokens keep their position relative to the text. */
  special(value: string) {
    if (this.sealed || this.response.signal.aborted)
      return

    this.controls.push({ type: 'special', value })
    this.deliver(this.segmenter.push(controlMarker))
  }

  /** Sends the text so far, unless a formula or another construct is still open. Then the flush follows its end. */
  flush() {
    if (this.sealed)
      return

    this.controls.push({ type: 'flush' })
    this.deliver([...this.segmenter.push(controlMarker), ...this.segmenter.flush()])
  }

  write(text: string): { status: 'accepted' | 'closed' } {
    if (this.sealed || this.response.signal.aborted)
      return { status: 'closed' }

    this.deliver(this.segmenter.push(text.replaceAll(controlMarker, '')))
    return { status: 'accepted' }
  }

  end() {
    if (this.sealed)
      return

    if (!this.response.signal.aborted)
      this.deliver(this.segmenter.end())
    this.sealed = true
    this.text?.close()
    this.intent?.end()
  }

  /**
   * Sends each segment as speech text, with its controls in source order. Controls that conversion lost are sent after
   * the text of their segment, in order.
   */
  private deliver(segments: readonly string[]) {
    if (this.response.signal.aborted)
      return

    for (const source of segments) {
      const count = source.split(controlMarker).length - 1
      const { segment, controls } = withEmoticonControls(source, this.controls.splice(0, count))
      const parts = toSpeechText(segment, { marker: controlMarker, language: this.output.language, before: this.spoken }).split(controlMarker)
      // Segments end inside a paragraph or between blocks. The space or the line break between them stays for TTS.
      const separator = /\n\s*$/.test(segment) ? '\n' : /[ \t]$/.test(segment) ? ' ' : ''
      parts.forEach((text, index) => {
        const last = index === parts.length - 1
        const spoken = last && text ? text + separator : text
        if (spoken)
          this.deliverText(spoken)
        if (text.trim())
          this.spoken = text

        const control = controls[index]
        if (control && !last)
          this.deliverControl(control)
      })
      controls.slice(parts.length - 1).forEach(control => this.deliverControl(control))
      // NOTICE:
      // The TTS chunker reads one grapheme past a sentence end, to tell `3.14` and `...` from an end. Without more text,
      // the last sentence of a segment waits for the next segment, which can be a long formula or code block.
      // Source: chunkTtsInput in packages/pipelines-audio/src/processors/tts-chunker.ts.
      // Remove when the chunker ends a chunk at the end of its input without lookahead.
      this.intent?.writeFlush()
    }
  }

  private deliverText(text: string) {
    if (this.text)
      this.text.write(text)
    else
      this.intent!.writeLiteral(text)
  }

  /** The chunker orders special tokens with the audio. Streaming providers handle them outside their text transport. */
  private deliverControl(control: SpeechControl) {
    if (control.type === 'flush') {
      this.intent?.writeFlush()
    }
    else if (this.intent) {
      this.intent.writeSpecial(control.value)
    }
    else {
      this.response.emit({ type: 'token-special', special: control.value })
      this.output.onSpecial?.(control.value)
    }
  }

  cancel(reason: string) {
    if (this.settled)
      return

    this.abort.abort(reason)
    this.text?.close()
    void this.outputReader?.cancel('Speech producer closed').catch(() => {})
    this.intent?.cancel(reason)
    this.settle({ status: 'cancelled', reason })
  }

  private fail(error: Error) {
    if (this.settled)
      return

    this.abort.abort(error)
    this.text?.close()
    void this.outputReader?.cancel('Speech producer closed').catch(() => {})
    this.intent?.cancel(error.message)
    this.settle({ status: 'failed', error })
  }

  private settle(outcome: Outcome) {
    if (this.settled)
      return

    this.sealed = true
    this.settled = true
    clearTimeout(this.timer)
    this.completion.resolve(outcome)
  }
}

/** Speech producers synthesize concurrently. Their reserved playback order follows creation order. */
export class VoiceResponse {
  private readonly abort = new AbortController()
  private readonly lifetime = new AbortController()
  private readonly listeners = new Set<(event: SpeechOutputEvent) => void>()
  private readonly streams: SpeechStream[] = []
  private ordered: Promise<unknown>
  private sealed = false
  private outcome: 'finished' | 'cancelled' | 'interrupted' | 'failed' | undefined
  private finishing: Promise<'finished' | 'cancelled' | 'interrupted' | 'failed'> | undefined
  private silence: Promise<PlaybackReceipt> | undefined
  readonly signal = this.abort.signal
  /** Aborts after the response closes: its producers settled and its playback is silent. `signal` aborts only on a stop. */
  readonly closedSignal = this.lifetime.signal
  readonly playback: PlaybackGroup
  readonly turn: TurnRef

  /** Speech of this response plays only after `earlier` settles, for example after other responses close. */
  constructor(turn: TurnRef, private readonly output: SpeechOutput, private readonly onClosed: () => void, earlier: Promise<unknown> = Promise.resolve()) {
    this.turn = Object.freeze({ ...turn })
    this.ordered = earlier
    this.playback = output.playback.openGroup(`${turn.sessionId}:${turn.turnId}`)
  }

  get closed(): boolean { return this.outcome !== undefined }

  /** Receives the speech events of this response until the returned function runs. */
  subscribe(listener: (event: SpeechOutputEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** The producers of this response report their speech here. A failing listener does not stop the speech. */
  emit(event: SpeechOutputEvent) {
    for (const listener of this.listeners) {
      try {
        listener(event)
      }
      catch (cause) {
        console.error('[VoiceResponse] Speech event listener failed', cause)
      }
    }
  }

  openSpeech(settings: { purpose: string, deadlineMs?: number }): SpeechStream {
    if (this.sealed)
      throw new Error('Response is closed to new speech')
    if (settings.deadlineMs !== undefined && (!Number.isFinite(settings.deadlineMs) || settings.deadlineMs < 0))
      throw new Error('Speech deadline must be finite and nonnegative')

    const previous = this.ordered
    const stream = new SpeechStream(this, settings.purpose, this.output)
    this.ordered = Promise.all([previous, stream.done])
    this.streams.push(stream)
    stream.start(previous, settings.deadlineMs)

    return stream
  }

  finish(): Promise<'finished' | 'cancelled' | 'interrupted' | 'failed'> {
    if (this.finishing)
      return this.finishing

    this.sealed = true
    this.streams.forEach(stream => stream.end())
    this.finishing = (async () => {
      const results = await Promise.all(this.streams.map(stream => stream.done))
      const receipt = await (this.silence ?? this.playback.finish())
      this.outcome ??= receipt.status === 'failed' || results.some(result => result.status === 'failed') ? 'failed' : 'finished'
      return this.outcome
    })()

    const close = () => {
      this.lifetime.abort('Response closed')
      this.listeners.clear()
      this.onClosed()
    }
    void this.finishing.then(close, close)
    return this.finishing
  }

  cancel(reason: string) {
    if (this.closed)
      return
    this.outcome = 'cancelled'
    this.stop(reason, 0)
    void this.finish().catch(() => {})
  }

  /** Triggering workflow: VoiceController.interrupt → close response delivery → fade playback and abort all producers. */
  interrupt(cause: string, fadeMs: number): Promise<PlaybackReceipt> {
    if (!this.closed) {
      this.outcome = 'interrupted'
      this.stop(cause, fadeMs)
      void this.finish().catch(() => {})
    }
    return this.silence ?? this.playback.finish()
  }

  private stop(reason: string, fadeMs: number) {
    this.sealed = true
    // The group installs its fade before stream cancellation requests individual clip stops.
    this.silence = this.playback.stop({ fadeMs })
    this.abort.abort(reason)
    this.streams.forEach(stream => stream.cancel(reason))
  }
}
