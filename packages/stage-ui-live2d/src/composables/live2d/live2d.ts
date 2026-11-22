import type { Live2DInputMappingMode } from '../../controls/input-mapping'

import { defineDeviceSetting, useDeviceSetting, useModelScopedSetting, useVersionedDeviceSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'

import { defaultLive2DFocusFollowOptions } from './focus-follow'

// The settings that this module reads and writes.
defineDeviceSetting('live2d', 'auto-blink-enabled')
defineDeviceSetting('live2d', 'force-auto-blink-enabled')
defineDeviceSetting('live2d', 'max-fps')
defineDeviceSetting('live2d', 'render-scale')

export type Live2DMotionDriver = 'magic' | 'universal'

const live2dMotionDriver = useModelScopedSetting<Live2DMotionDriver>('live2d', 'live2d.motion-driver', 'universal')
/** Routes AIRI control signals through the input bindings of the active model. */
const live2dInputMappingMode = useModelScopedSetting<Live2DInputMappingMode>('live2d', 'live2d.input-mapping-mode', 'default')
const live2dEyeTracking = useModelScopedSetting<boolean>('live2d', 'live2d.eye-tracking', true)
/** Offset from model center to the eyes of the model, in percentages of full model width/height */
const live2dModelEyeOffset = useModelScopedSetting('live2d', 'live2d.model-eye-offset', { x: 0, y: 0 })
/** Delay of the cursor tracking, in seconds. 0 follows without a delay. */
const live2dFocusSmoothing = useModelScopedSetting<number>('live2d', 'live2d.focus-smoothing', defaultLive2DFocusFollowOptions.smoothingSeconds)
/** Share of the full head and body turn toward the cursor, from 0 to 1. */
const live2dFocusHeadStrength = useModelScopedSetting<number>('live2d', 'live2d.focus-head-strength', defaultLive2DFocusFollowOptions.headStrength)
/** Share of the full eye turn toward the cursor, from 0 to 1. */
const live2dFocusEyeStrength = useModelScopedSetting<number>('live2d', 'live2d.focus-eye-strength', defaultLive2DFocusFollowOptions.eyeStrength)
const live2dIdleAnimationEnabled = useModelScopedSetting<boolean>('live2d', 'live2d.idle-animation-enabled', true)
/** Let the avatar look around while no cursor tracking source is active. */
const live2dForceIdleEyeAnimation = useModelScopedSetting<boolean>('live2d', 'live2d.idle-eye-animation-enabled', true)
const live2dAutoBlinkEnabled = useVersionedDeviceSetting<boolean>('live2d.auto-blink-enabled', true, {
  defaultVersion: '2.0.0',
  satisfiesVersionBy(beforeVersion, afterVersion) {
    if (beforeVersion === afterVersion) {
      return true
    }

    return false
  },
})
const live2dForceAutoBlinkEnabled = useVersionedDeviceSetting<boolean>('live2d.force-auto-blink-enabled', true, {
  defaultVersion: '2.0.0',
  satisfiesVersionBy(beforeVersion, afterVersion) {
    if (beforeVersion === afterVersion) {
      return true
    }

    return false
  },
})
const live2dExpressionEnabled = useModelScopedSetting<boolean>('live2d', 'live2d.expression-enabled', false)
const live2dShadowEnabled = useModelScopedSetting<boolean>('live2d', 'live2d.shadow-enabled', true)
const live2dMaxFps = useDeviceSetting<number>('live2d.max-fps', 0)
const live2dRenderScale = useDeviceSetting<number>('live2d.render-scale', 2)

function resetState() {
  live2dMotionDriver.reset()
  live2dInputMappingMode.reset()
  live2dEyeTracking.reset()
  live2dModelEyeOffset.reset()
  live2dFocusSmoothing.reset()
  live2dFocusHeadStrength.reset()
  live2dFocusEyeStrength.reset()
  live2dIdleAnimationEnabled.reset()
  live2dForceIdleEyeAnimation.reset()
  live2dAutoBlinkEnabled.reset()
  live2dForceAutoBlinkEnabled.reset()
  live2dExpressionEnabled.reset()
  live2dShadowEnabled.reset()
  live2dMaxFps.reset()
  live2dRenderScale.reset()
}

export const useSettingsLive2d = defineStore('settings-live2d', () => {
  return {
    live2dMotionDriver,
    live2dInputMappingMode,
    live2dEyeTracking,
    live2dModelEyeOffset,
    live2dFocusSmoothing,
    live2dFocusHeadStrength,
    live2dFocusEyeStrength,
    live2dIdleAnimationEnabled,
    live2dForceIdleEyeAnimation,
    live2dAutoBlinkEnabled,
    live2dForceAutoBlinkEnabled,
    live2dExpressionEnabled,
    live2dShadowEnabled,
    live2dMaxFps,
    live2dRenderScale,
    resetState,
  }
})
