import type { LipSync } from '@proj-airi/model-driver-lipsync'
import type { Ref } from 'vue'

import { createLipSyncTap } from '@proj-airi/model-driver-lipsync/runtime'
import { onScopeDispose, shallowRef, watch } from 'vue'

type Disconnect = () => void | Promise<void>
type ConnectSpeech = (node: AudioNode) => Disconnect
type Tap = Awaited<ReturnType<typeof createLipSyncTap>>

interface Source {
  tap: Tap
  connect: ConnectSpeech
  reset?: Promise<void>
}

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
  const onStateChange = () => {
    running.value = context.state === 'running'
  }
  context.addEventListener('statechange', onStateChange)
  onScopeDispose(() => context.removeEventListener('statechange', onStateChange))

  // Warm up before the first syllable. A closed, suspended or replaced source retires pending setup too.
  watch(() => running.value ? getConnector() : undefined, async (connect, _, onCleanup) => {
    if (!connect)
      return

    let cancelled = false
    onCleanup(() => {
      cancelled = true
      const previous = ready.value
      ready.value = undefined
      previous?.tap.dispose()
    })
    try {
      const tap = await createLipSyncTap(context)
      if (cancelled)
        tap.dispose()
      else
        ready.value = { tap, connect }
    }
    catch (error) {
      if (!cancelled)
        console.error('[lip-sync] Failed to load the worklet.', error)
    }
  }, { immediate: true })

  let current: Tap | undefined
  let heardSpeech = false

  // A late disconnection of the same node also removes its new connection. Serialize reuse per worklet.
  async function release(source: Source, disconnect: Disconnect) {
    try {
      await disconnect()
      if (source === ready.value)
        await source.tap.reset()
    }
    catch (error) {
      if (source === ready.value) {
        ready.value = undefined
        source.tap.dispose()
      }
      console.error('[lip-sync] Failed to release speech.', error)
    }
  }

  watch([ready, speaking], async ([source, active], _, onCleanup) => {
    if (!source || !active)
      return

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

    // Match the decoder's speech and closure thresholds so quiet noise leaves the idle pose intact.
    // Once speech starts, keep control of the mouth through pauses until playback ends.
    heardSpeech ||= frame.speech > 0.4 || frame.closure > 0.14 || frame.open > 0
    return heardSpeech ? frame : undefined
  }
}
