import type { UseQueueReturn } from '@proj-airi/stream-kit'

import type { LiveAudioSource, PcmBlock } from './audio-input'

import { createQueue } from '@proj-airi/stream-kit'
import { nanoid } from 'nanoid/non-secure'

import { AudioInput } from './audio-input'

/**
 * How much of one clip was rendered, and when, on the driver clock.
 *
 * A caller aligns later output with `interval`, for example a clip that starts 2 seconds after this one ends.
 * Estimated rendered position is not proof of perception or an exact spoken word boundary.
 */
export interface PlayedAudio {
  readonly throughMs: number
  /** Driver clock milliseconds of the first and last rendered sample. Undefined when no audio was rendered. */
  readonly interval?: { readonly startMs: number, readonly endMs: number }
}

/** The group's output state when it settled, with the rendered audio of each clip that started. */
export type PlaybackReceipt = {
  readonly groupId: string
  readonly played: readonly ({ readonly clipId: string } & PlayedAudio)[]
} & ({ readonly status: 'silent' } | { readonly status: 'failed', readonly error: Error })

/** Clip cancellation stops only its audio and preserves the containing group's remaining queue. */
export interface PlaybackClip {
  readonly id: string
  readonly audio: Blob | ReadableStream<PcmBlock>
  readonly signal?: AbortSignal
  /**
   * Earliest driver clock time, in milliseconds, for the first sample. Omission starts when audio is ready.
   * A group still starts clips in order, so a clip never starts before the previous clip ends.
   */
  readonly startAtMs?: number
  /** The driver calls this when the first audio is scheduled for playback. */
  readonly onStart?: () => void
}

/** Stop resolves only after silence. Driver failure rejects instead of reporting false silence. */
export interface PlayingAudio {
  readonly done: Promise<PlayedAudio>
  stop: (options: { fadeMs: number }) => Promise<PlayedAudio>
}

/**
 * The platform owns the audio clock, decoding, audio-clock fades, and owned node cleanup.
 *
 * `TNode` is the node type of the platform audio graph, for example `AudioNode` in a browser. A driver without a graph keeps `never`.
 */
export interface PlaybackDriver<TNode = never> {
  /** Current audio clock time in milliseconds. `startAtMs` and `PlayedAudio.interval` use this clock. */
  nowMs: () => number
  play: (clip: PlaybackClip) => PlayingAudio
  /**
   * The mixed audio of every clip that this driver plays, as it leaves the driver.
   * A driver that cannot read its own output leaves it out.
   */
  readonly output?: LiveAudioSource
  /**
   * Connects a node of the platform graph to the mixed audio, after the fades of each clip. Returns the disconnection.
   * Use it for consumers that need a graph node, such as a lip sync worklet. A driver without a graph leaves it out.
   */
  connect?: (node: TNode) => () => void
}

/** Group identity is fresh even when labels match. Finished and stopped groups cannot reopen. */
export interface PlaybackGroup {
  readonly id: string
  /** The caller's name for diagnostics, for example a conversation turn. It does not affect playback. */
  readonly label: string
  enqueue: (clip: PlaybackClip) => Promise<'ended' | 'stopped' | 'failed'>
  finish: () => Promise<PlaybackReceipt>
  stop: (options: { fadeMs: number }) => Promise<PlaybackReceipt>
}

/** Conversation ownership stays outside this audio-only contract. */
export interface AudioPlayback<TNode = never> {
  /** Current driver clock time in milliseconds, for callers that compute `startAtMs`. */
  nowMs: () => number
  openGroup: (label: string) => PlaybackGroup
  /** The played audio as a shared input. Undefined when the driver cannot read its output. */
  readonly output?: AudioInput
  /** Connects a platform graph node to the played audio, see {@link PlaybackDriver.connect}. */
  readonly connect?: (node: TNode) => () => void
}

interface PendingClip {
  readonly clip: PlaybackClip
  readonly result: ReturnType<typeof Promise.withResolvers<'ended' | 'stopped' | 'failed'>>
  readonly onAbort: () => void
}

function releaseClip(clip: PlaybackClip) {
  if (clip.audio instanceof ReadableStream)
    return clip.audio.cancel('Playback discarded the clip').catch(() => {})
}

function discard(entry: PendingClip, status: 'stopped' | 'failed') {
  entry.clip.signal?.removeEventListener('abort', entry.onAbort)
  void releaseClip(entry.clip)
  entry.result.resolve(status)
}

class OutputGroup implements PlaybackGroup {
  readonly id = nanoid()
  private readonly completion = Promise.withResolvers<PlaybackReceipt>()
  private readonly pending: PendingClip[] = []
  private readonly played = new Map<string, PlayedAudio>()
  private readonly ids = new Set<string>()
  private active: { entry: PendingClip, audio: PlayingAudio, release: () => void } | undefined
  private sealed = false
  private stopping = false
  private settled = false

  constructor(
    private readonly driver: PlaybackDriver,
    readonly label: string,
    private groups?: UseQueueReturn<OutputGroup>,
  ) {}

  /** The queue owns this turn through gaps between clips and the final fade. */
  async playTurn() {
    this.groups = undefined
    this.next()
    await this.completion.promise
  }

  enqueue(clip: PlaybackClip) {
    if (clip.startAtMs !== undefined && !Number.isFinite(clip.startAtMs)) {
      void releaseClip(clip)
      throw new Error('Clip start time must be finite')
    }
    if (this.sealed || clip.signal?.aborted) {
      void releaseClip(clip)
      return Promise.resolve('stopped' as const)
    }
    if (this.ids.has(clip.id)) {
      void releaseClip(clip)
      return Promise.resolve('failed' as const)
    }
    this.ids.add(clip.id)
    const entry: PendingClip = {
      clip,
      result: Promise.withResolvers<'ended' | 'stopped' | 'failed'>(),
      onAbort: () => {
        const index = this.pending.indexOf(entry)
        if (index < 0)
          return
        this.pending.splice(index, 1)
        discard(entry, 'stopped')
        // During driver.play(), onStart can abort a sibling before this.active is set.
        // Only a group still waiting for its turn can settle here.
        if (this.groups && this.sealed && !this.pending.length)
          this.complete()
      },
    }
    this.pending.push(entry)
    clip.signal?.addEventListener('abort', entry.onAbort, { once: true })
    if (this.groups && this.ids.size === 1)
      this.groups.enqueue(this)
    else
      this.next()
    return entry.result.promise
  }

  finish() {
    this.sealed = true
    this.next()
    return this.completion.promise
  }

  stop(options: { fadeMs: number }) {
    if (!Number.isFinite(options.fadeMs) || options.fadeMs < 0)
      throw new Error('Fade duration must be finite and nonnegative')
    if (this.stopping || this.settled)
      return this.completion.promise
    this.sealed = true
    this.stopping = true
    for (const entry of this.pending.splice(0))
      discard(entry, 'stopped')
    const active = this.active
    if (!active) {
      this.complete()
    }
    else {
      void Promise.resolve().then(() => active.audio.stop(options)).then((receipt) => {
        active.release()
        this.played.set(active.entry.clip.id, receipt)
        active.entry.result.resolve('stopped')
        this.active = undefined
        this.complete()
      }, cause => this.fail(cause))
    }
    return this.completion.promise
  }

  /** Triggering workflow: group enqueue or driver completion → next owned clip → platform playback. */
  private next() {
    if (this.active || this.settled || this.stopping)
      return
    // A queued group can seal before its turn. An empty group can finish immediately.
    if (this.groups && this.pending.length)
      return
    let entry = this.pending.shift()
    while (entry?.clip.signal?.aborted) {
      discard(entry, 'stopped')
      entry = this.pending.shift()
    }
    if (!entry) {
      if (this.sealed)
        this.complete()
      return
    }
    // Once the driver owns the clip, cancellation must wait for silence.
    entry.clip.signal?.removeEventListener('abort', entry.onAbort)
    try {
      const active = { entry, audio: this.driver.play(entry.clip), release: () => {} }
      this.active = active
      let cancelled = false
      const finish = (receipt: PlayedAudio, status: 'ended' | 'stopped') => {
        active.release()
        if (this.active !== active || this.stopping)
          return
        this.played.set(active.entry.clip.id, receipt)
        active.entry.result.resolve(status)
        this.active = undefined
        this.next()
      }
      const abort = () => {
        if (this.stopping || this.active !== active || cancelled)
          return
        cancelled = true
        void Promise.resolve().then(() => active.audio.stop({ fadeMs: 0 })).then(receipt => finish(receipt, 'stopped'), cause => this.fail(cause))
      }
      active.release = () => active.entry.clip.signal?.removeEventListener('abort', abort)
      active.entry.clip.signal?.addEventListener('abort', abort, { once: true })
      void active.audio.done.then((receipt) => {
        if (!cancelled)
          finish(receipt, 'ended')
      }, cause => this.fail(cause))
      if (active.entry.clip.signal?.aborted)
        abort()
    }
    catch (cause) {
      void releaseClip(entry.clip)
      entry.result.resolve('failed')
      this.fail(cause)
    }
  }

  private fail(cause: unknown) {
    if (this.settled)
      return
    this.sealed = true
    this.active?.release()
    this.active?.entry.result.resolve('failed')
    this.active = undefined
    for (const entry of this.pending.splice(0))
      discard(entry, 'failed')
    this.complete(cause instanceof Error ? cause : new Error('Playback failed', { cause }))
  }

  private complete(error?: Error) {
    if (this.settled)
      return
    this.settled = true
    const played = [...this.played].map(([clipId, audio]) => ({ clipId, ...audio }))
    this.completion.resolve(error ? { groupId: this.id, played, status: 'failed', error } : { groupId: this.id, played, status: 'silent' })
  }
}

export interface PlaybackOptions {
  /**
   * Play groups in order of their first accepted clip. Each group holds its turn until it finishes, stops, or fails.
   * @default false
   */
  readonly serialized?: boolean
}

/** Groups play independently by default. Each playback instance owns its own scheduling policy. */
export class Playback<TNode = never> implements AudioPlayback<TNode> {
  /**
   * The played audio as a shared input, for observers such as a level meter. Undefined when the driver cannot read its output.
   *
   * The first subscriber opens the tap of the driver and the last one closes it, so an unobserved playback costs nothing.
   */
  readonly output: AudioInput | undefined
  readonly connect: ((node: TNode) => () => void) | undefined

  private readonly groups?: UseQueueReturn<OutputGroup>

  constructor(private readonly driver: PlaybackDriver<TNode>, options: PlaybackOptions = {}) {
    if (options.serialized)
      this.groups = createQueue<OutputGroup>({ handlers: [({ data }) => data.playTurn()] })
    this.output = driver.output ? new AudioInput(driver.output) : undefined
    this.connect = driver.connect ? node => driver.connect!(node) : undefined
  }

  nowMs() {
    return this.driver.nowMs()
  }

  openGroup(label: string): PlaybackGroup {
    return new OutputGroup(this.driver, label, this.groups)
  }
}
