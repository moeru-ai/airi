import type { LipSync } from '@proj-airi/model-driver-lipsync'
import type { Ref } from 'vue'

import { createLipSyncTap } from '@proj-airi/model-driver-lipsync/runtime'
import { withTimeout } from 'es-toolkit'
import { onScopeDispose, ref, shallowRef, watch } from 'vue'

type Disconnect = () => void | Promise<void>
type ConnectSpeech = (node: AudioNode) => Disconnect
type Tap = Awaited<ReturnType<typeof createLipSyncTap>>

interface Source {
  tap: Tap
  connect: ConnectSpeech
  reset?: Promise<void>
}

const resetTimeoutMs = 2000

/**
 * The playback host owns one worklet across model changes. Return no connector to disable analysis.
 * Renderers pull the latest pose without sending audio frames through Vue.
 */
export function useLipSync(
  context: AudioContext,
  speaking: Readonly<Ref<boolean>>,
  getConnector: () => ConnectSpeech | undefined,
): LipSync {
  const running = shallowRef(context.state === 'running')
  const ready = shallowRef<Source>()
  const generation = ref(0)
  let recovery: 'idle' | 'replacing' | 'waiting' = 'idle'

  // Queue setup once even if the worklet fails during disconnect and reports multiple errors.
  function requestSetup() {
    generation.value++
  }

  const onStateChange = () => {
    running.value = context.state === 'running'
  }
  context.addEventListener('statechange', onStateChange)
  onScopeDispose(() => context.removeEventListener('statechange', onStateChange))

  // Warm up before the first syllable. A closed, suspended or replaced source retires pending setup too.
  watch([() => running.value ? getConnector() : undefined, generation], async ([connect], [previousConnector], onCleanup) => {
    if (!connect)
      return

    // If a replacement fails before its first frame, wait for the next utterance.
    if (connect !== previousConnector) {
      recovery = 'idle'
    }
    else if (recovery === 'replacing') {
      recovery = 'waiting'
      return
    }
    else {
      recovery = 'replacing'
    }

    const lifetime = new AbortController()
    const { signal } = lifetime
    onCleanup(() => {
      lifetime.abort()
      const previous = ready.value
      ready.value = undefined
      previous?.tap.dispose()
    })
    try {
      const tap = await createLipSyncTap(context)
      if (signal.aborted) {
        tap.dispose()
        return
      }

      // A processor can stop between resets. Some Chromium versions report this as an error event.
      tap.node.addEventListener('processorerror', requestSetup, { signal })
      tap.node.addEventListener('error', requestSetup, { signal })
      ready.value = { tap, connect }
    }
    catch (error) {
      if (signal.aborted)
        return

      recovery = 'waiting'
      console.error('[lip-sync] Failed to load the worklet.', error)
    }
  }, { immediate: true })

  let current: Tap | undefined
  let heardSpeech = false

  // A late disconnection of the same node also removes its new connection. Serialize reuse per worklet.
  async function release(source: Source, disconnect: Disconnect) {
    try {
      await disconnect()
      if (source !== ready.value)
        return

      // A lost acknowledgement leaves this node waiting forever. Never reconnect it to another clip.
      await withTimeout(source.tap.reset, resetTimeoutMs)
    }
    catch (error) {
      if (source === ready.value)
        requestSetup()
      console.error('[lip-sync] Failed to release speech.', error)
    }
  }

  watch([ready, speaking], async ([source, active], [, wasActive], onCleanup) => {
    if (!active)
      return
    if (!source) {
      if (!wasActive && recovery === 'waiting')
        requestSetup()
      return
    }

    const { tap, connect } = source
    let cancelled = false
    let disconnect: Disconnect | undefined
    onCleanup(() => {
      cancelled = true
      current = undefined
      heardSpeech = false
      if (disconnect)
        source.reset = release(source, disconnect)
    })
    try {
      if (source.reset)
        await source.reset
      if (cancelled)
        return
      disconnect = connect(tap.node)
      current = tap
    }
    catch (error) {
      console.error('[lip-sync] Failed to connect speech.', error)
    }
  }, { immediate: true, flush: 'sync' })

  return () => {
    const frame = current?.latest
    if (!frame || !frame.tick)
      return undefined

    recovery = 'idle'

    // Match the decoder's speech and closure thresholds so quiet noise leaves the idle pose intact.
    // Once speech starts, keep control of the mouth through pauses until playback ends.
    heardSpeech ||= frame.speech > 0.4 || frame.closure > 0.14 || frame.open > 0
    return heardSpeech ? frame : undefined
  }
}
