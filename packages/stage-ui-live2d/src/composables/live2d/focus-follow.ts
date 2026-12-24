import type { Live2DFocusTargetMode } from './eye-tracking'

import { live2DPoseAngleDegrees } from './focus-bias'

/** How the head and the eyes follow the focus of the Pixi model. */
export interface Live2DFocusFollowOptions {
  /** Time constant of the follow motion, in seconds. 0 follows without a delay. @default 0 */
  smoothingSeconds: number
  /** Share of the full head and body turn toward the cursor, from 0 to 1. @default 1 */
  headStrength: number
  /** Share of the full eye turn toward the cursor, from 0 to 1. @default 1 */
  eyeStrength: number
}

/** Keeps the focus motion of Pixi unchanged. */
export const defaultLive2DFocusFollowOptions: Live2DFocusFollowOptions = Object.freeze({
  smoothingSeconds: 0,
  headStrength: 1,
  eyeStrength: 1,
})

/** Time constant of a strength change, in seconds. It hides the switch between the cursor and the idle focus. */
const strengthFadeSeconds = 0.2

/** One frame of the focus motion. */
export interface Live2DFocusFollowFrame {
  /** Focus of the Pixi focus controller, from -1 to 1 on each axis. */
  focus: { x: number, y: number }
  /** Target of the focus. The strengths apply in each mode except `idle`. */
  mode: Live2DFocusTargetMode
  /** Time since the previous frame, in seconds. */
  elapsedSeconds: number
}

/** Values to add to the Cubism parameters in one frame. */
export type Live2DFocusOffsets = Record<
  | 'ParamEyeBallX'
  | 'ParamEyeBallY'
  | 'ParamAngleX'
  | 'ParamAngleY'
  | 'ParamAngleZ'
  | 'ParamBodyAngleX',
  number
>

/** The share of the remaining distance to cover in one step. */
function stepShare(elapsedSeconds: number, timeConstantSeconds: number): number {
  if (timeConstantSeconds <= 0)
    return 1
  return 1 - Math.exp(-Math.max(0, elapsedSeconds) / timeConstantSeconds)
}

/**
 * Creates the focus follower of one Live2D model.
 *
 * With the default options, the offsets are equal to those of `updateFocus` in
 * pixi-live2d-display. The exponential step gives the same motion at each frame rate.
 */
export function createLive2DFocusFollow() {
  const focus = { x: 0, y: 0 }
  const strength = { head: 1, eye: 1 }

  function step(frame: Live2DFocusFollowFrame, options: Live2DFocusFollowOptions): Live2DFocusOffsets {
    const follow = stepShare(frame.elapsedSeconds, options.smoothingSeconds)
    focus.x += (frame.focus.x - focus.x) * follow
    focus.y += (frame.focus.y - focus.y) * follow

    const idle = frame.mode === 'idle'
    const fade = stepShare(frame.elapsedSeconds, strengthFadeSeconds)
    strength.head += ((idle ? 1 : options.headStrength) - strength.head) * fade
    strength.eye += ((idle ? 1 : options.eyeStrength) - strength.eye) * fade

    const headDegrees = live2DPoseAngleDegrees.head * strength.head
    return {
      ParamEyeBallX: focus.x * strength.eye,
      ParamEyeBallY: focus.y * strength.eye,
      ParamAngleX: focus.x * headDegrees,
      ParamAngleY: focus.y * headDegrees,
      ParamAngleZ: -focus.x * focus.y * headDegrees,
      ParamBodyAngleX: focus.x * live2DPoseAngleDegrees.body * strength.head,
    }
  }

  return { step }
}
