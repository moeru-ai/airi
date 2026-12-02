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
  let pendingReset: Promise<void> | undefined

  function reset() {
    if (lipSync.disposed || context.state === 'closed')
      return

    const request = lipSync.reset({ preserveCmvn: true })
    pendingReset = request
    void request.then(() => {
      if (pendingReset !== request)
        return

      lastTick = 0
      ageSeconds = 0
      pendingReset = undefined
    }, (error) => {
      if (pendingReset === request && !lipSync.disposed && context.state !== 'closed') {
        console.error('[model-driver-lipsync] Failed to reset the worklet.', error)
        void dispose()
      }
    })
  }

  return {
    node: lipSync.node,
    read(deltaSeconds) {
      if (pendingReset || lipSync.disposed || context.state !== 'running')
        return undefined

      lipSync.read(frame)
      ageSeconds = frame.tick === lastTick ? ageSeconds + Math.max(0, deltaSeconds) : 0
      lastTick = frame.tick
      return frame.tick > 0 && ageSeconds < frameTimeoutSeconds ? frame : undefined
    },
    reset,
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
  let cancelled = false
  let analyzer: LipSyncAnalyzer | undefined
  let disconnect: (() => void) | undefined

  void createLipSyncAnalyzer(context)
    .then(async (result) => {
      if (cancelled) {
        await result.dispose()
        return
      }
      analyzer = result
      disconnect = connect(result.node)
      onReady(result)
    })
    .catch((error) => {
      void analyzer?.dispose()
      if (!cancelled)
        onError(error)
    })

  return () => {
    cancelled = true
    try {
      disconnect?.()
    }
    finally {
      void analyzer?.dispose()
    }
  }
}
