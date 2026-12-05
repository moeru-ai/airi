import type { SerializableDesktopCapturerSource } from '@proj-airi/electron-screen-capture'
import type { Live2DLipSync } from '@proj-airi/model-driver-lipsync'
import type {
  SystemAudioLipSyncCallbacks,
  SystemAudioLipSyncDriver,
  SystemAudioLipSyncOptions,
  SystemAudioLipSyncOutput,
} from '@proj-airi/stage-ui/stores/system-audio-lipsync'

import { setupElectronScreenCapture } from '@proj-airi/electron-screen-capture/renderer'
import { getElectronEventaContext } from '@proj-airi/electron-vueuse'
import { createLive2DLipSync } from '@proj-airi/model-driver-lipsync'
import { clamp } from 'es-toolkit'

const inputAnalyserFFTSize = 1024

/** Electron adapter that connects renderer-local system audio to Live2D lipsync. */
export class Live2DSystemAudioLipSyncDriver implements SystemAudioLipSyncDriver {
  private readonly screenCapture = setupElectronScreenCapture(getElectronEventaContext())
  private generation = 0
  private stream: MediaStream | undefined
  private pendingStart: Promise<void> | undefined
  private processor: Live2DLipSyncProcessor | undefined
  private callbacks: SystemAudioLipSyncCallbacks | undefined

  async start(options: SystemAudioLipSyncOptions, callbacks: SystemAudioLipSyncCallbacks): Promise<void> {
    if (this.stream) {
      this.callbacks = callbacks
      this.updateOptions(options)
      return
    }
    if (this.pendingStart) {
      await this.pendingStart
      if (!this.stream)
        await this.start(options, callbacks)
      return
    }

    this.callbacks = callbacks
    const generation = ++this.generation
    const processor = new Live2DLipSyncProcessor(output => this.callbacks?.onOutput(output))
    this.processor = processor
    processor.updateOptions(options)
    this.pendingStart = this.screenCapture.selectWithSource(
      (sources: SerializableDesktopCapturerSource[]) => {
        if (sources.length === 0)
          throw new Error('No screen source available')
        return sources[0].id
      },
      () => navigator.mediaDevices.getDisplayMedia({ video: true, audio: true }),
      { sourcesOptions: { types: ['screen'] } },
    )
      .then(async (stream) => {
        stream.getVideoTracks().forEach((track) => {
          track.stop()
          stream.removeTrack(track)
        })
        if (stream.getAudioTracks().length === 0) {
          stream.getTracks().forEach(track => track.stop())
          throw new Error('No audio track available in the system audio stream')
        }

        if (generation !== this.generation) {
          stream.getTracks().forEach(track => track.stop())
          return
        }

        try {
          await processor.start(stream)
          if (generation !== this.generation) {
            processor.stop()
            stream.getTracks().forEach(track => track.stop())
            return
          }
          this.stream = stream
          stream.getAudioTracks().forEach((track) => {
            track.addEventListener('ended', () => {
              if (this.stream !== stream)
                return
              if (stream.getAudioTracks().every(audioTrack => audioTrack.readyState === 'ended'))
                this.handleInputEnded()
            }, { once: true })
          })
        }
        catch (error) {
          processor.stop()
          if (this.processor === processor) {
            this.processor = undefined
            this.callbacks = undefined
          }
          stream.getTracks().forEach(track => track.stop())
          throw error
        }
      })
      .catch((error) => {
        if (this.processor === processor) {
          processor.stop()
          this.processor = undefined
          this.callbacks = undefined
        }
        throw error
      })
      .finally(() => {
        this.pendingStart = undefined
      })

    return this.pendingStart
  }

  updateOptions(options: SystemAudioLipSyncOptions): void {
    this.processor?.updateOptions(options)
  }

  stop(): void {
    this.generation++
    const stream = this.stream
    this.stream = undefined
    this.processor?.stop()
    this.processor = undefined
    this.callbacks = undefined
    stream?.getTracks().forEach(track => track.stop())
  }

  dispose(): void {
    this.stop()
  }

  private handleInputEnded(): void {
    this.generation++
    this.stream = undefined
    this.processor?.stop()
    this.processor = undefined
    this.callbacks?.onEnded()
    this.callbacks = undefined
  }
}

/** Converts one system-audio stream into serializable Live2D mouth movement. */
class Live2DLipSyncProcessor {
  private context: AudioContext | undefined
  private source: MediaStreamAudioSourceNode | undefined
  private analyser: AnalyserNode | undefined
  private frequencies: Uint8Array<ArrayBuffer> | undefined
  private lipSync: Live2DLipSync | undefined
  private outputFrameId = 0
  private inputVolumeThreshold = 0.08

  constructor(private readonly emitOutput: (output: SystemAudioLipSyncOutput) => void) {}

  async start(stream: MediaStream): Promise<void> {
    this.stop()

    const context = new AudioContext()
    this.context = context
    try {
      const source = context.createMediaStreamSource(stream)
      this.source = source
      this.analyser = context.createAnalyser()
      this.analyser.fftSize = inputAnalyserFFTSize
      this.analyser.smoothingTimeConstant = 0.8
      this.frequencies = new Uint8Array(this.analyser.frequencyBinCount)
      source.connect(this.analyser)

      const lipSync = await createLive2DLipSync(context, { cap: 1 })
      if (this.context !== context) {
        await lipSync.dispose()
        return
      }

      this.lipSync = lipSync
      source.connect(lipSync.node)
      this.outputFrameId = requestAnimationFrame(this.updateOutput)
    }
    catch (error) {
      if (this.context === context)
        this.stop()
      throw error
    }
  }

  stop(): void {
    cancelAnimationFrame(this.outputFrameId)
    this.outputFrameId = 0
    void this.lipSync?.dispose()
    this.lipSync = undefined
    this.analyser?.disconnect()
    this.analyser = undefined
    this.frequencies = undefined
    this.source?.disconnect()
    this.source = undefined
    void this.context?.close()
    this.context = undefined
    this.emitOutput({ inputLevel: 0, mouthOpen: 0, mouthForm: 0 })
  }

  updateOptions(options: SystemAudioLipSyncOptions): void {
    this.inputVolumeThreshold = clamp(options.inputVolumeThreshold, 0, 1)
  }

  private updateOutput = (frameAtMs: number): void => {
    if (!this.analyser || !this.frequencies)
      return

    this.analyser.getByteFrequencyData(this.frequencies)
    const inputLevel = this.frequencies.length
      ? this.frequencies.reduce((peak, value) => Math.max(peak, value), 0) / 255
      : 0
    const mouth = inputLevel >= this.inputVolumeThreshold ? this.lipSync?.getMouth(frameAtMs) : undefined
    this.emitOutput({ inputLevel, mouthOpen: mouth?.mouthOpen ?? 0, mouthForm: mouth?.mouthForm ?? 0 })
    this.outputFrameId = requestAnimationFrame(this.updateOutput)
  }
}
