import type { Live2DLipSync } from '@proj-airi/model-driver-lipsync'
import type { Profile, WLipSyncVowelWeights } from '@proj-airi/model-driver-lipsync/shared/wlipsync'
import type { K2DSpeechSource } from '@proj-airi/stage-ui-k2d'

import { createLive2DLipSync } from '@proj-airi/model-driver-lipsync'
import { createWLipSyncVowelDriver, wlipsyncProfile } from '@proj-airi/model-driver-lipsync/shared/wlipsync'

const closed = Object.freeze({ A: 0, E: 0, I: 0, O: 0, U: 0 })
const releaseSeconds = 0.12

function analysisProfile(sampleRate: number): Profile {
  const profile = wlipsyncProfile as Profile
  // NOTICE:
  // Limit the input window to the sample budget of the standard 48 kHz profile.
  // At 192 kHz, both 1024 and 512 samples overflow the worklet's fixed WASM stack.
  // Source: wlipsync 1.3.1, dist/audio-processor.js and wlipsync.wasm, execute().
  // Remove after the full profile passes the high-rate playback test without a stack overflow.
  let sampleCount = profile.sampleCount
  while (sampleCount * sampleRate > profile.sampleCount * 48000)
    sampleCount /= 2
  return { ...profile, sampleCount }
}

function close(lipSync: Live2DLipSync) {
  lipSync.node.onprocessorerror = null
  lipSync.node.disconnect()
  lipSync.node.port.close()
}

/**
 * One Stage owns one worklet for Live2D or K2D. A reset drops only the sampled pose.
 * Disposal invalidates pending setup and detaches the node from playback.
 */
export class StageSpeechSource implements K2DSpeechSource {
  onProcessorError?: () => void
  private lipSync?: Live2DLipSync
  private pending?: Promise<void>
  private disconnect?: () => void
  private disposed = false
  private playing = false
  private elapsedMs = 0
  private readonly driver = createWLipSyncVowelDriver(() => this.elapsedMs)
  private open = 0
  private releaseLeftSeconds = 0

  constructor(
    private readonly context: AudioContext,
    private readonly connect: (node: AudioNode) => () => void,
    private readonly renderer: 'live2d' | 'k2d',
  ) {}

  /** Concurrent turns share setup. A later turn can retry a failed worklet. */
  setup() {
    if (this.disposed || this.lipSync)
      return Promise.resolve()
    this.pending ??= this.attach().finally(() => {
      this.pending = undefined
    })
    return this.pending
  }

  private async attach() {
    const profile = this.renderer === 'k2d' ? analysisProfile(this.context.sampleRate) : wlipsyncProfile as Profile
    const lipSync = await createLive2DLipSync(this.context, profile, {
      mouthUpdateIntervalMs: 50,
      mouthLerpWindowMs: 50,
    })
    if (this.disposed) {
      close(lipSync)
      return
    }
    try {
      this.disconnect = this.connect(lipSync.node)
      this.lipSync = lipSync
      if (this.renderer === 'k2d') {
        lipSync.node.onprocessorerror = () => {
          this.detach()
          this.onProcessorError?.()
        }
      }
    }
    catch (error) {
      close(lipSync)
      throw error
    }
  }

  /** Live2D keeps the original rate limit and interpolation. */
  getMouthOpen() {
    return this.lipSync?.getMouthOpen() ?? 0
  }

  setPlaying(playing: boolean) {
    if (this.playing === playing)
      return
    this.playing = playing
    this.driver.reset()
    this.releaseLeftSeconds = !playing && this.open > 0 ? releaseSeconds : 0
    if (playing)
      this.open = 0
  }

  /** K2D samples once per draw. The driver uses the same capped delta for smoothing and silence. */
  sample(deltaSeconds: number) {
    if (!this.playing) {
      if (this.releaseLeftSeconds <= 0)
        return
      this.releaseLeftSeconds = Math.max(0, this.releaseLeftSeconds - deltaSeconds)
      return { open: this.open * this.releaseLeftSeconds / releaseSeconds, vowels: closed }
    }
    this.elapsedMs += deltaSeconds * 1000
    const node = this.lipSync?.node
    const vowels: WLipSyncVowelWeights = node && this.context.state === 'running' ? this.driver.update(node, deltaSeconds) : closed
    // The shared driver caps its strongest vowel at 0.49. A full vowel opens about 80% of the curve mouth.
    this.open = Math.min(1, Math.max(vowels.A, vowels.I, vowels.U, vowels.E, vowels.O) * 1.65)
    return { open: this.open, vowels }
  }

  reset() {
    this.elapsedMs = 0
    this.driver.reset()
    this.open = 0
    this.releaseLeftSeconds = 0
  }

  private detach() {
    this.reset()
    this.disconnect?.()
    this.disconnect = undefined
    if (this.lipSync)
      close(this.lipSync)
    this.lipSync = undefined
  }

  dispose() {
    this.disposed = true
    this.playing = false
    this.onProcessorError = undefined
    this.detach()
  }
}
