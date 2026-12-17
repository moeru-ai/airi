import type {
  AmbientLightEnvironment,
  NormalizedRectangle,
  ScreenAmbientLightMode,
  ScreenAmbientLightSource,
} from '../screen-ambient-light'

import { defineStore } from 'pinia'
import { shallowRef } from 'vue'

import { ambientLightDefaults, ambientLightNeutralEnvironment, wholeWindowRectangle } from '../screen-ambient-light'
import { defineDeviceSetting, useDeviceSetting } from '../storage'

// The settings that this module reads and writes.
defineDeviceSetting('ambient-light', 'enabled')
defineDeviceSetting('ambient-light', 'mode')
defineDeviceSetting('ambient-light', 'source')
defineDeviceSetting('ambient-light', 'strength')
defineDeviceSetting('ambient-light', 'tint')
defineDeviceSetting('ambient-light', 'backlight')
defineDeviceSetting('ambient-light', 'base-curve')
defineDeviceSetting('ambient-light', 'capture-interval-ms')
defineDeviceSetting('ambient-light', 'color-boost')
defineDeviceSetting('ambient-light', 'dark-base')
defineDeviceSetting('ambient-light', 'forced-color')
defineDeviceSetting('ambient-light', 'local-share')
defineDeviceSetting('ambient-light', 'neutral-color-weight')
defineDeviceSetting('ambient-light', 'response-ms')
defineDeviceSetting('ambient-light', 'sample-width')
defineDeviceSetting('ambient-light', 'squint')
defineDeviceSetting('ambient-light', 'translucent-wrap')
defineDeviceSetting('ambient-light', 'wrap-diffuse')
defineDeviceSetting('ambient-light', 'wrap-intensity')
defineDeviceSetting('ambient-light', 'wrap-saturation')

export const useSettingsScreenAmbientLight = defineStore('settings-screen-ambient-light', () => {
  // These describe the screen behind the AIRI window, not one renderer, so they
  // stay out of the Live2D package that owns the only shader reading them today.
  const screenAmbientLightEnabled = useDeviceSetting<boolean>('ambient-light.enabled', ambientLightDefaults.enabled)
  const screenAmbientLightSource = useDeviceSetting<ScreenAmbientLightSource>('ambient-light.source', ambientLightDefaults.source)
  const screenAmbientLightForcedColor = useDeviceSetting<string>('ambient-light.forced-color', ambientLightDefaults.forcedColor)
  const screenAmbientLightMode = useDeviceSetting<ScreenAmbientLightMode>('ambient-light.mode', ambientLightDefaults.mode)
  const screenAmbientLightStrength = useDeviceSetting<number>('ambient-light.strength', ambientLightDefaults.strength)
  const screenAmbientLightSquint = useDeviceSetting<number>('ambient-light.squint', ambientLightDefaults.squint)
  const screenAmbientLightCaptureIntervalMs = useDeviceSetting<number>('ambient-light.capture-interval-ms', ambientLightDefaults.captureIntervalMs)
  const screenAmbientLightSampleWidth = useDeviceSetting<number>('ambient-light.sample-width', ambientLightDefaults.sampleWidth)
  const screenAmbientLightResponseMs = useDeviceSetting<number>('ambient-light.response-ms', ambientLightDefaults.responseMs)
  const screenAmbientLightNeutralColorWeight = useDeviceSetting<number>('ambient-light.neutral-color-weight', ambientLightDefaults.sampling.neutralColorWeight)
  const screenAmbientLightDarkBase = useDeviceSetting<number>('ambient-light.dark-base', ambientLightDefaults.filter.darkBase)
  const screenAmbientLightBaseCurve = useDeviceSetting<number>('ambient-light.base-curve', ambientLightDefaults.filter.baseCurve)
  const screenAmbientLightLocalShare = useDeviceSetting<number>('ambient-light.local-share', ambientLightDefaults.filter.localShare)
  const screenAmbientLightTint = useDeviceSetting<number>('ambient-light.tint', ambientLightDefaults.filter.tint)
  const screenAmbientLightColorBoost = useDeviceSetting<number>('ambient-light.color-boost', ambientLightDefaults.filter.colorBoost)
  const screenAmbientLightWrapIntensity = useDeviceSetting<number>('ambient-light.wrap-intensity', ambientLightDefaults.filter.wrapIntensity)
  const screenAmbientLightWrapSaturation = useDeviceSetting<number>('ambient-light.wrap-saturation', ambientLightDefaults.filter.wrapSaturation)
  const screenAmbientLightWrapDiffuse = useDeviceSetting<number>('ambient-light.wrap-diffuse', ambientLightDefaults.filter.wrapDiffuse)
  const screenAmbientLightBacklight = useDeviceSetting<number>('ambient-light.backlight', ambientLightDefaults.filter.backlight)
  const screenAmbientLightTranslucentWrap = useDeviceSetting<boolean>('ambient-light.translucent-wrap', ambientLightDefaults.filter.translucentWrap)

  function resetState() {
    screenAmbientLightEnabled.reset()
    screenAmbientLightSource.reset()
    screenAmbientLightForcedColor.reset()
    screenAmbientLightMode.reset()
    screenAmbientLightStrength.reset()
    screenAmbientLightSquint.reset()
    screenAmbientLightCaptureIntervalMs.reset()
    screenAmbientLightSampleWidth.reset()
    screenAmbientLightResponseMs.reset()
    screenAmbientLightNeutralColorWeight.reset()
    screenAmbientLightDarkBase.reset()
    screenAmbientLightBaseCurve.reset()
    screenAmbientLightLocalShare.reset()
    screenAmbientLightTint.reset()
    screenAmbientLightColorBoost.reset()
    screenAmbientLightWrapIntensity.reset()
    screenAmbientLightWrapSaturation.reset()
    screenAmbientLightWrapDiffuse.reset()
    screenAmbientLightBacklight.reset()
    screenAmbientLightTranslucentWrap.reset()
  }

  return {
    screenAmbientLightEnabled,
    screenAmbientLightSource,
    screenAmbientLightForcedColor,
    screenAmbientLightMode,
    screenAmbientLightStrength,
    screenAmbientLightSquint,
    screenAmbientLightCaptureIntervalMs,
    screenAmbientLightSampleWidth,
    screenAmbientLightResponseMs,
    screenAmbientLightNeutralColorWeight,
    screenAmbientLightDarkBase,
    screenAmbientLightBaseCurve,
    screenAmbientLightLocalShare,
    screenAmbientLightTint,
    screenAmbientLightColorBoost,
    screenAmbientLightWrapIntensity,
    screenAmbientLightWrapSaturation,
    screenAmbientLightWrapDiffuse,
    screenAmbientLightBacklight,
    screenAmbientLightTranslucentWrap,
    resetState,
  }
})

/** Holds the latest screen-derived environment for the active renderer. */
export const useScreenAmbientLightEnvironment = defineStore('screen-ambient-light-environment', () => {
  const environment = shallowRef<AmbientLightEnvironment>(ambientLightNeutralEnvironment)
  /**
   * Where the renderer drew its subject inside the stage window, in window
   * units, as the capture measured it.
   *
   * The maps are placed around this rectangle, so a renderer has to read the
   * same one to turn a fragment position into a map position. Publishing it
   * beside the light keeps the two from drifting apart.
   */
  const subject = shallowRef<NormalizedRectangle>(wholeWindowRectangle)
  const active = shallowRef(false)

  function setEnvironment(next: AmbientLightEnvironment, nextSubject: NormalizedRectangle = wholeWindowRectangle) {
    environment.value = next
    subject.value = nextSubject
    active.value = true
  }

  function reset() {
    environment.value = ambientLightNeutralEnvironment
    subject.value = wholeWindowRectangle
    active.value = false
  }

  return {
    environment,
    subject,
    active,
    setEnvironment,
    reset,
  }
})
