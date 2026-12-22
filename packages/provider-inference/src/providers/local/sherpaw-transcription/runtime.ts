import type { FinishResult, Request as SherpawRequest, SherpawSpeechTransport } from '@sherpaw/xsai-transcription'
import type { TranscriptionModel } from '@xsai/audio'

import type { StreamTranscriptionSnapshot } from '../../../types'
import type { SherpawTranscriptionHost } from './index'
import type { SherpawModelId } from './models'

import { toFloat32FromPCM16 } from '@proj-airi/audio/encoding'
import { OnlineRecognizerTypes } from '@sherpaw/asr'
import { asRemoteUrl, createSherpawProvider, streamTranscription } from '@sherpaw/xsai-transcription'

import { joinTranscriptSegments } from './transcript'

export interface SherpawStreamOptions {
  abortSignal?: AbortSignal
  inputAudioStream?: ReadableStream<ArrayBuffer | ArrayBufferView>
  startSherpaw?: (options: SherpawStreamOptions) => SherpawStreamResult
}

export interface SherpawStreamResult {
  fullStream: ReadableStream<StreamTranscriptionSnapshot>
  text: Promise<string>
  textStream: ReadableStream<string>
}

type RecognizerEvent = NonNullable<SherpawSpeechTransport['events']> extends ReadableStream<infer E> ? E : never

/** The sample rate of every Sherpaw model in AIRI. */
const SAMPLE_RATE = 16000

/**
 * Silence pushed after a speech input, so the streaming recognizer emits its last words.
 * Sherpa-ONNX streaming examples pad the tail with about 0.66 s of silence.
 */
const TAIL_PADDING_SAMPLES = Math.round(SAMPLE_RATE * 0.8)

/**
 * One loaded recognizer that later speech inputs reuse.
 *
 * A new Worker loads the model again, and that load takes seconds on a phone. So the recognizer stream stays open
 * between inputs, like a long streaming session with an endpoint after each input.
 * Sherpaw's `finish` closes the recognizer stream for good, so an input ends with tail silence and a reset instead.
 */
interface LoadedRecognizer {
  readonly busy: boolean
  /** Loads the model before the first input. Later loads of the same Worker return at once. */
  load: () => Promise<void>
  /** Gives the recognizer to one speech input. The input must call `release` when it ends. */
  lease: () => { request: SherpawRequest<RecognizerEvent, FinishResult>, events: ReadableStream<RecognizerEvent>, release: () => Promise<void> }
  terminate: () => void
}

/** Enqueues an event, unless the reader of the input has cancelled its stream. */
function enqueueOrDrop(controller: ReadableStreamDefaultController<RecognizerEvent>, event: RecognizerEvent) {
  try {
    controller.enqueue(event)
  }
  catch {}
}

/** Closes the stream of an input, unless its reader has cancelled it already. */
function closeOrIgnore(controller: ReadableStreamDefaultController<RecognizerEvent>) {
  try {
    controller.close()
  }
  catch {}
}

function createLoadedRecognizer(transport: SherpawSpeechTransport & { events: ReadableStream<RecognizerEvent> }): LoadedRecognizer {
  let busy = false
  let current: ReadableStreamDefaultController<RecognizerEvent> | undefined
  let lastText = ''

  // The transport has one event stream for its whole life. Each input reads its own stream.
  void (async () => {
    const reader = transport.events.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done)
        return
      if (value.type === 'transcription.partial')
        lastText = value.text
      // A reader of the input can cancel its stream. The events of the Worker still go on to later inputs.
      if (current)
        enqueueOrDrop(current, value)
    }
  })().catch(() => {}).finally(() => {
    if (current)
      closeOrIgnore(current)
    current = undefined
  })

  function lease() {
    busy = true
    lastText = ''
    let controller!: ReadableStreamDefaultController<RecognizerEvent>
    const events = new ReadableStream<RecognizerEvent>({
      start(value) {
        controller = value
      },
    })
    current = controller
    let released = false

    /** Frees the recognizer for the next input at once. The returned promise settles after the recognizer reset. */
    function release(): Promise<void> {
      if (released)
        return Promise.resolve()
      released = true
      // The transport runs commands in order, so a later input pushes audio only after this reset.
      const reset = transport.reset?.().catch(() => {}) ?? Promise.resolve()
      if (current === controller)
        current = undefined
      closeOrIgnore(controller)
      busy = false
      return reset
    }

    const request: SherpawRequest<RecognizerEvent, FinishResult> = {
      events,
      inputSampleRate: SAMPLE_RATE,
      load: transport.load,
      push: transport.push,
      async finish() {
        await transport.push({ sampleRate: SAMPLE_RATE, samples: Array.from<number>({ length: TAIL_PADDING_SAMPLES }).fill(0) })
        // The Worker sends its events before the reply to `push`, so every partial of this input is already read.
        enqueueOrDrop(controller, { type: 'transcription.completed' })
        return { text: lastText, sentenceCount: lastText ? 1 : 0 }
      },
      dispose: release,
    }
    return { request, events, release }
  }

  return {
    get busy() {
      return busy
    },
    load: transport.load,
    lease,
    terminate: transport.terminateSpeech,
  }
}

/** Loaded recognizers that a Provider instance keeps. A second one covers an input that starts while the last one finishes. */
const MAX_KEPT_RECOGNIZERS = 2

/**
 * Creates a Provider instance for one configured model.
 *
 * A caller that holds the instance, for example Hearing during a voice call, starts each input without a model load.
 */
export function createProvider(config: { model: SherpawModelId }, host: SherpawTranscriptionHost) {
  const kept = new Set<LoadedRecognizer>()
  const extras = new Set<LoadedRecognizer>()

  function createRecognizer(abortSignal?: AbortSignal) {
    const resource = host.models.find(({ model }) => model.id === config.model)
    if (!resource)
      throw new Error(`Sherpaw model "${config.model}" is not exposed by this application.`)
    const { model, files } = resource
    // Vite resolves bundled URLs. Other entries keep their pinned remote URLs.
    const provider = createSherpawProvider(files.source === 'remote'
      ? { workerURL: host.workerURL, fetch: host.fetchModel }
      : { workerURL: host.workerURL })
    // A kept Worker outlives the input that loads it, so only the model fetch of an extra Worker follows the input abort.
    const transport = provider.speech({
      metadata: asRemoteUrl(new URL(files.metadata, document.baseURI), { signal: abortSignal }),
      data: asRemoteUrl(new URL(files.data, document.baseURI), { signal: abortSignal }),
      sampleRate: SAMPLE_RATE,
      recognizerConfig: {
        type: model.recognizer === 'paraformer' ? OnlineRecognizerTypes.Paraformer : OnlineRecognizerTypes.Transducer,
        modelConfig: { modelingUnit: model.modelingUnit },
      },
    })
    if (!transport.events)
      throw new Error('Sherpaw did not provide transcription events.')
    return createLoadedRecognizer(Object.assign(transport, { events: transport.events }))
  }

  function acquireRecognizer(abortSignal?: AbortSignal) {
    for (const recognizer of kept) {
      if (!recognizer.busy)
        return { recognizer, extra: false }
    }
    if (kept.size < MAX_KEPT_RECOGNIZERS) {
      const recognizer = createRecognizer()
      kept.add(recognizer)
      return { recognizer, extra: false }
    }
    const recognizer = createRecognizer(abortSignal)
    extras.add(recognizer)
    return { recognizer, extra: true }
  }

  function endRecognizer(recognizer: LoadedRecognizer) {
    recognizer.terminate()
    kept.delete(recognizer)
    extras.delete(recognizer)
  }

  function startSherpaw(options: SherpawStreamOptions): SherpawStreamResult {
    if (!options.inputAudioStream)
      throw new TypeError('Sherpaw requires a mono PCM16 audio stream at 16000 Hz.')
    options.abortSignal?.throwIfAborted()

    const { recognizer, extra } = acquireRecognizer(options.abortSignal)
    const { request, events, release } = recognizer.lease()
    // Only a failed recognizer command ends a kept Worker. A capture that ends with an error leaves the Worker usable.
    let failed = false
    const failOnError = <T>(command: Promise<T>) => command.catch((error: unknown) => {
      failed = true
      throw error
    })
    // Sherpaw's text streams append deltas. AIRI needs indexed partials to replace corrections.
    const [executionEvents, snapshotEvents] = events.tee()
    const live = streamTranscription({
      ...request,
      events: executionEvents,
      load: () => failOnError(request.load()),
      push: payload => failOnError(request.push(payload)),
      finish: () => failOnError(request.finish()),
    })
    void live.fullStream.cancel()
    void live.textStream.cancel()
    // AIRI joins the text from snapshots. Without this handler, an aborted input leaves this promise unhandled.
    live.text.catch(() => {})

    const sentences = new Map<number, string>()
    const fullStream = snapshotEvents.pipeThrough(new TransformStream({
      transform(event, controller: TransformStreamDefaultController<StreamTranscriptionSnapshot>) {
        if (event.type === 'transcription.partial')
          sentences.set(event.index, event.text)
        else if (event.type !== 'transcription.completed')
          return

        controller.enqueue({
          type: 'transcript.text.snapshot',
          text: joinTranscriptSegments(sentences.values()),
          isFinal: event.type === 'transcription.completed',
          locale: 'und',
          startMilliseconds: 0,
          durationMilliseconds: 0,
        })
      },
    }))
    const pump = options.inputAudioStream.pipeThrough(new TransformStream({
      transform(chunk: ArrayBuffer | ArrayBufferView, controller) {
        const bytes = ArrayBuffer.isView(chunk)
          ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
          : new Uint8Array(chunk)
        controller.enqueue(toFloat32FromPCM16(bytes))
      },
    })).pipeTo(live.input, { signal: options.abortSignal })

    const text = Promise.all([pump, live.done]).then(([, result]) => {
      // The snapshot stream retains corrected partials by sentence index.
      // The finish result covers the last sentence when no partial was emitted.
      return joinTranscriptSegments(sentences.values()) || result.text
    }).catch((error) => {
      if (options.abortSignal?.aborted)
        throw options.abortSignal.reason
      throw error
    }).finally(() => {
      void release()
      // A failed Worker can hold a broken recognizer. An extra Worker ends with its input.
      if (failed || extra)
        endRecognizer(recognizer)
    })

    return {
      fullStream,
      text,
      // Hearing consumes fullStream snapshots for replacement semantics.
      textStream: new ReadableStream<string>({ start: controller => controller.close() }),
    }
  }

  return {
    transcription(model: string, options: { abortSignal?: AbortSignal } = {}) {
      const transcriptionModel: TranscriptionModel = async () => {
        throw new Error('Sherpaw transcription requires a live PCM16 audio stream. Use executeSherpawStream.')
      }
      return Object.assign(transcriptionModel, {
        baseURL: 'sherpaw://transcription',
        model,
        ...options,
        startSherpaw,
      })
    },
    /**
     * Starts the model load before the first speech input, so that input does not wait for it.
     * A failed load ends its Worker, and the next input loads a new one.
     */
    async preload() {
      if (kept.size)
        return
      const recognizer = createRecognizer()
      kept.add(recognizer)
      try {
        await recognizer.load()
      }
      catch (error) {
        endRecognizer(recognizer)
        throw error
      }
    },
    dispose() {
      for (const recognizer of [...kept, ...extras])
        recognizer.terminate()
      kept.clear()
      extras.clear()
    },
  }
}
