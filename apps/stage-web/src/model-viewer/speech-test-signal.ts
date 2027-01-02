/**
 * A short voice-like signal for the mouth test of the model viewer.
 *
 * It feeds the same lip sync path that played speech uses, so the mouth moves as it does in the app.
 * The signal never reaches the speakers: the mix has no connection to the destination.
 */
export class SpeechTestSignal {
  readonly context = new AudioContext()
  private readonly mix = this.context.createGain()

  /** Connects a lip sync node to the test signal. Returns the disconnection. */
  connect = (node: AudioNode) => {
    this.mix.connect(node)
    return () => this.mix.disconnect(node)
  }

  /** Plays about two seconds of syllables. Resolves when the signal ends. */
  async play(seconds = 2.4): Promise<void> {
    await this.context.resume()
    const start = this.context.currentTime
    const end = start + seconds

    const voice = this.context.createOscillator()
    voice.type = 'sawtooth'
    voice.frequency.setValueAtTime(170, start)

    // A moving band-pass filter changes the vowel, as the mouth shape does in speech.
    const formant = this.context.createBiquadFilter()
    formant.type = 'bandpass'
    formant.Q.value = 4
    const formants = [800, 350, 300, 500, 600]
    const syllable = 0.2
    const envelope = this.context.createGain()
    envelope.gain.setValueAtTime(0, start)
    for (let index = 0, time = start; time < end; index++, time += syllable) {
      formant.frequency.setValueAtTime(formants[index % formants.length]!, time)
      envelope.gain.linearRampToValueAtTime(0.9, time + syllable * 0.35)
      envelope.gain.linearRampToValueAtTime(0.05, time + syllable)
    }
    envelope.gain.linearRampToValueAtTime(0, end)

    voice.connect(formant).connect(envelope).connect(this.mix)
    voice.start(start)
    voice.stop(end)
    await new Promise<void>(resolve => voice.addEventListener('ended', () => resolve(), { once: true }))
    envelope.disconnect()
  }

  dispose(): void {
    void this.context.close()
  }
}
