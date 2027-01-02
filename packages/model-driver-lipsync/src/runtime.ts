/// <reference types="vite/client" />

import wasm from 'pyoko-web/pyoko.wasm?url&no-inline'
import workletUrl from 'pyoko-web/worklet?worker&url'

import { createLipSync } from 'pyoko-web'

/**
 * Analyze a branch of a mix that already has an output. The caller owns the source and context.
 * Disconnect the source before reset. Wait for reset before connecting the next source.
 */
export async function createLipSyncTap(context: AudioContext) {
  const sync = await createLipSync(context, { wasm, workletUrl })
  const mute = context.createGain()
  mute.gain.value = 0
  try {
    sync.node.connect(mute).connect(context.destination)
  }
  catch (error) {
    sync.dispose()
    throw error
  }

  return {
    node: sync.node,
    get latest() {
      // A suspended context can retain the last open mouth indefinitely.
      return context.state === 'running' ? sync.latest : undefined
    },
    reset: sync.reset,
    dispose() {
      sync.dispose()
      mute.disconnect()
    },
  }
}
