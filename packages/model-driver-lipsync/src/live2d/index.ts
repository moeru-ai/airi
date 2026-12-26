import type { LipSyncAnalyzer } from '../runtime'
import type { Live2DMouth } from '../shared'

import { createLipSyncAnalyzer } from '../runtime'
import { createLive2DMouthProjection } from '../shared'

export type { Live2DMouth } from '../shared'

export interface Live2DLipSync {
  readonly node: LipSyncAnalyzer['node']
  /** Read both mouth parameters at the current render frame time. The next read reuses the result. */
  getMouth: (frameAtMs: number) => Readonly<Live2DMouth>
  dispose: () => Promise<void>
}

export interface Live2DLipSyncOptions {
  /**
   * Limits ParamMouthOpenY independently of ParamMouthForm.
   * @default 0.7
   */
  cap?: number
}

/** Create an analysis tap that drives the Live2D mouth. */
export async function createLive2DLipSync(
  audioContext: AudioContext,
  { cap = 0.7 }: Live2DLipSyncOptions = {},
): Promise<Live2DLipSync> {
  const analyzer = await createLipSyncAnalyzer(audioContext)
  const projectMouth = createLive2DMouthProjection()
  let lastFrameAtMs: number | undefined

  function getMouth(frameAtMs: number) {
    const deltaMs = lastFrameAtMs === undefined ? 0 : Math.max(0, frameAtMs - lastFrameAtMs)
    lastFrameAtMs = frameAtMs
    const mouth = projectMouth(analyzer.read(deltaMs / 1000))
    mouth.mouthOpen = Math.min(cap, mouth.mouthOpen)
    return mouth
  }

  return { node: analyzer.node, getMouth, dispose: analyzer.dispose }
}
