import { createLipSyncTap } from './runtime'

/** Input settings for Live2D lip sync from system audio. */
export interface SystemAudioLipSyncOptions {
  /** Minimum normalized input level that can drive mouth movement. */
  inputVolumeThreshold: number
}

/** One visualization and motion sample from system audio. */
export interface SystemAudioLipSyncOutput {
  mouthOpen: number
  mouthForm: number
  /** Peak frequency-bin amplitude normalized to the range from 0 to 1. */
  inputLevel: number
}

export interface SystemAudioLipSyncCallbacks {
  onOutput: (output: SystemAudioLipSyncOutput) => void
  onEnded: () => void
}

/** The capture session exposed to the Live2D devtools. */
export interface SystemAudioLipSyncDriver {
  start: (options: SystemAudioLipSyncOptions, callbacks: SystemAudioLipSyncCallbacks) => Promise<void>
  updateOptions: (options: SystemAudioLipSyncOptions) => void
  stop: () => void
  dispose: () => void
}

interface Session {
  context: AudioContext
  callbacks: SystemAudioLipSyncCallbacks
  stream?: MediaStream
  source?: MediaStreamAudioSourceNode
  lipSync?: Awaited<ReturnType<typeof createLipSyncTap>>
  frameId?: number
}

/** Owns the system-audio stream and analysis graph. The desktop host supplies capture. */
export class SystemAudioLipSync implements SystemAudioLipSyncDriver {
  private session: Session | undefined
  private pendingStart: Promise<void> | undefined
  private generation = 0
  private inputVolumeThreshold = 0.08

  constructor(private readonly capture: () => Promise<MediaStream>) {}

  async start(options: SystemAudioLipSyncOptions, callbacks: SystemAudioLipSyncCallbacks): Promise<void> {
    if (this.pendingStart) {
      const generation = this.generation
      await this.pendingStart
      if (generation === this.generation)
        await this.start(options, callbacks)
      return
    }

    this.updateOptions(options)
    if (this.session) {
      this.session.callbacks = callbacks
      return
    }

    const session = { context: new AudioContext(), callbacks }
    this.session = session
    this.pendingStart = this.open(session).finally(() => {
      this.pendingStart = undefined
    })
    return this.pendingStart
  }

  private async open(session: Session) {
    try {
      // Start capture and resume during the same user gesture. Capture can finish after stop().
      const capture = this.capture().then((stream) => {
        if (this.session !== session) {
          for (const track of stream.getTracks())
            track.stop()
          return
        }
        session.stream = stream
        for (const track of stream.getVideoTracks()) {
          track.stop()
          stream.removeTrack(track)
        }
        return stream
      })
      const [stream] = await Promise.all([capture, session.context.resume()])
      if (!stream || this.session !== session)
        return

      const tracks = stream.getAudioTracks()
      if (!tracks.some(track => track.readyState === 'live'))
        throw new Error('No live audio track in the system audio stream')

      const { context } = session
      const source = context.createMediaStreamSource(stream)
      session.source = source
      const analyser = context.createAnalyser()
      analyser.fftSize = 1024
      analyser.smoothingTimeConstant = 0.8
      const frequencies = new Uint8Array(analyser.frequencyBinCount)
      source.connect(analyser)

      const lipSync = await createLipSyncTap(context)
      if (this.session !== session) {
        lipSync.dispose()
        return
      }
      session.lipSync = lipSync
      source.connect(lipSync.node)

      if (tracks.every(track => track.readyState === 'ended'))
        throw new Error('The system audio stream ended during setup')

      for (const track of tracks) {
        track.addEventListener('ended', () => {
          if (this.session === session && tracks.every(track => track.readyState === 'ended')) {
            this.stop()
            session.callbacks.onEnded()
          }
        }, { once: true })
      }

      const updateOutput = () => {
        analyser.getByteFrequencyData(frequencies)
        const inputLevel = frequencies.reduce((peak, value) => Math.max(peak, value), 0) / 255
        const frame = inputLevel >= this.inputVolumeThreshold ? lipSync.latest : undefined
        session.callbacks.onOutput({
          inputLevel,
          mouthOpen: frame?.open ?? 0,
          mouthForm: frame?.form ?? 0,
        })
        if (this.session === session)
          session.frameId = requestAnimationFrame(updateOutput)
      }
      session.frameId = requestAnimationFrame(updateOutput)
    }
    catch (error) {
      if (this.session === session) {
        this.stop()
        throw error
      }
    }
  }

  updateOptions(options: SystemAudioLipSyncOptions): void {
    this.inputVolumeThreshold = Math.min(1, Math.max(0, options.inputVolumeThreshold))
  }

  stop(): void {
    this.generation++
    const session = this.session
    if (!session)
      return
    this.session = undefined
    if (session.frameId !== undefined)
      cancelAnimationFrame(session.frameId)
    session.source?.disconnect()
    session.lipSync?.dispose()
    session.stream?.getTracks().forEach(track => track.stop())
    if (session.context.state !== 'closed')
      void session.context.close()
    session.callbacks.onOutput({ inputLevel: 0, mouthOpen: 0, mouthForm: 0 })
  }

  dispose(): void {
    this.stop()
  }
}
