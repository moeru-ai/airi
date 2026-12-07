/// <reference types="vite/client" />

import type { Frame } from 'pyoko-web'

import wasm from 'pyoko-web/pyoko.wasm?url&no-inline'
import workletUrl from 'pyoko-web/worklet?worker&url'

import { createFrame, createLipSync } from 'pyoko-web'

/** An analysis-only tap on an AudioContext owned by the caller. */
export interface LipSyncAnalyzer {
  readonly node: AudioWorkletNode
  /** Read a borrowed frame. It is valid until the next read. */
  read: (deltaSeconds: number) => Frame | undefined
  /** Clear frames from the previous speech. Reads wait for the worklet acknowledgement. */
  reset: () => void
  dispose: () => Promise<void>
}

/** Maximum time to keep a frame when the worklet stops sending updates. */
const frameTimeoutSeconds = 0.16

export async function createLipSyncAnalyzer(context: AudioContext): Promise<LipSyncAnalyzer> {
  const lipSync = await createLipSync(context, { wasm, workletUrl })
  const frame = createFrame()
  const mute = context.createGain()
  mute.gain.value = 0

  function dispose() {
    if (!lipSync.disposed) {
      context.removeEventListener('statechange', flushReset)
      lipSync.removeEventListener('processorerror', onProcessorError)
      lipSync.node.disconnect()
      mute.disconnect()
    }
    return lipSync.dispose().catch(error => console.error('[model-driver-lipsync] Failed to dispose the worklet.', error))
  }

  function onProcessorError() {
    console.error('[model-driver-lipsync] The Pyoko worklet stopped processing audio.')
    void dispose()
  }

  try {
    lipSync.node.connect(mute).connect(context.destination)
    lipSync.addEventListener('processorerror', onProcessorError)
  }
  catch (error) {
    await dispose()
    throw error
  }

  let lastTick = 0
  let ageSeconds = 0
  let needsReset = false
  let resetting = false

  // While the context is suspended, the worklet cannot acknowledge a reset.
  // Suppress old frames until a running context completes the queued reset.
  function flushReset() {
    if (!needsReset || resetting || lipSync.disposed || context.state !== 'running')
      return

    needsReset = false
    resetting = true
    void lipSync.reset({ preserveCmvn: true }).then(() => {
      lastTick = 0
      ageSeconds = 0
      resetting = false
      flushReset()
    }, () => {
      // The next read can retry. A timeout does not invalidate the audio graph.
      needsReset = true
      resetting = false
    })
  }

  context.addEventListener('statechange', flushReset)

  return {
    node: lipSync.node,
    read(deltaSeconds) {
      flushReset()
      if (needsReset || resetting || lipSync.disposed || context.state !== 'running')
        return undefined

      lipSync.read(frame)
      ageSeconds = frame.tick === lastTick ? ageSeconds + Math.max(0, deltaSeconds) : 0
      lastTick = frame.tick
      return frame.tick > 0 && ageSeconds < frameTimeoutSeconds ? frame : undefined
    },
    reset() {
      needsReset = true
      flushReset()
    },
    dispose,
  }
}

/** Connect an analyzer and cancel its setup or release its connection when the caller stops. */
export function observeLipSync(
  context: AudioContext,
  connect: (node: AudioNode) => () => void,
  onReady: (analyzer: LipSyncAnalyzer) => void,
  onError: (error: unknown) => void,
): () => void {
  let stopped = false
  let starting = false
  let suspendedDuringSetup = false
  let analyzer: LipSyncAnalyzer | undefined
  let disconnect: (() => void) | undefined

  function onStateChange() {
    if (context.state === 'closed') {
      stop()
      return
    }
    if (context.state !== 'running') {
      suspendedDuringSetup = starting
      return
    }
    void start()
  }

  async function start() {
    if (stopped || starting || analyzer || context.state !== 'running')
      return

    starting = true
    suspendedDuringSetup = false
    let retry = false
    try {
      const result = await createLipSyncAnalyzer(context)
      if (stopped) {
        await result.dispose()
        return
      }
      analyzer = result
      disconnect = connect(result.node)
      onReady(result)
    }
    catch (error) {
      retry = !analyzer && suspendedDuringSetup
      if (!stopped && !retry) {
        try {
          stop()
        }
        finally {
          onError(error)
        }
      }
    }
    finally {
      starting = false
    }
    if (retry)
      void start()
  }

  function stop() {
    if (stopped)
      return
    stopped = true
    context.removeEventListener('statechange', onStateChange)
    try {
      disconnect?.()
    }
    catch (error) {
      onError(error)
    }
    finally {
      void analyzer?.dispose()
      disconnect = undefined
      analyzer = undefined
    }
  }

  context.addEventListener('statechange', onStateChange)
  onStateChange()
  return stop
}
