import type { LipSyncAnalyzer } from '../runtime'

import { createLipSyncAnalyzer } from '../runtime'
import { projectMouthOpen } from '../shared'

export interface Live2DLipSync {
  readonly node: LipSyncAnalyzer['node']
  /** Read the mouth opening at the current render frame time. */
  getMouthOpen: (frameAtMs: number) => number
  dispose: () => Promise<void>
}

export interface Live2DLipSyncOptions {
  /** Maximum mouth opening. The default is 0.7. */
  cap?: number
}

/** Create an analysis tap that drives the Live2D mouth opening. */
export async function createLive2DLipSync(
  audioContext: AudioContext,
  { cap = 0.7 }: Live2DLipSyncOptions = {},
): Promise<Live2DLipSync> {
  const analyzer = await createLipSyncAnalyzer(audioContext)
  const weights: Record<string, number> = {}
  let lastFrameAtMs: number | undefined

  function getMouthOpen(frameAtMs: number) {
    const deltaMs = lastFrameAtMs === undefined ? 0 : Math.max(0, frameAtMs - lastFrameAtMs)
    lastFrameAtMs = frameAtMs
    const frame = analyzer.read(deltaMs / 1000)
    return frame ? Math.min(cap, projectMouthOpen(frame, weights)) : 0
  }

  return { node: analyzer.node, getMouthOpen, dispose: analyzer.dispose }
}
