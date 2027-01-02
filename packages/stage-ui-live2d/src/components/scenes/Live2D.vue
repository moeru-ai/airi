<script setup lang="ts">
import type { PresenceBubbleState } from '@proj-airi/stage-shared'

import type { Live2DEyeFocusSource, Live2DTouch } from '../../composables/live2d'
import type { Live2DContext } from '../../contexts/live2d'

import { isElectronWindow, presenceBubbleIdle } from '@proj-airi/stage-shared'
import { useScreenAmbientLightEnvironment, useSettingsScreenAmbientLight } from '@proj-airi/stage-shared/stores/screen-ambient-light'
import { Screen } from '@proj-airi/ui'
import { useDocumentVisibility, useElementVisibility, useEventListener } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed, onUnmounted, ref, watch } from 'vue'

import Live2DCanvas from './live2d/Canvas.vue'
import Live2DModel from './live2d/Model.vue'
import Live2DPresenceBubble from './live2d/presence-bubble.vue'

import { createLive2DTouchGestureTracker, useLive2DEyeFocusFor, useSettingsLive2d } from '../../composables/live2d'
import { useLive2DFrameRate } from '../../composables/live2d/frame-rate'
import { createLive2D, provideLive2D } from '../../contexts/live2d'

import '../../utils/live2d-zip-loader'
import '../../utils/live2d-opfs-registration'

const props = withDefaults(defineProps<{
  cursorPosition?: Live2DEyeFocusSource
  /** Controls of this renderer. The scene owns a new context when this is not set. */
  context?: Live2DContext
  modelSrc?: string
  modelId?: string
  /** Scene painted inside the canvas, behind the model. */
  backgroundUrl?: string | null

  paused?: boolean
  audioContext?: AudioContext
  connectSpeech?: (node: AudioNode) => () => void
  speechActive?: boolean
  themeColorsHue?: number
  themeColorsHueDynamic?: boolean
  /** Drives the bubble above the character. */
  presence?: PresenceBubbleState
}>(), {
  presence: () => presenceBubbleIdle,
  paused: false,
  speechActive: false,
  themeColorsHue: 220.44,
  themeColorsHueDynamic: false,
})

const emit = defineEmits<{
  error: [error: Error]
  /** A pointer tapped the character, or stroked its head. The model already plays its own reaction from the press. */
  touch: [touch: Live2DTouch]
}>()

const componentState = defineModel<'pending' | 'loading' | 'mounted'>('state', { default: 'pending' })
const componentStateCanvas = defineModel<'pending' | 'loading' | 'mounted'>('canvasState', { default: 'pending' })
const componentStateModel = defineModel<'pending' | 'loading' | 'mounted'>('modelState', { default: 'pending' })

const live2d = props.context ?? createLive2D()
provideLive2D(live2d)

const live2dCanvasRef = ref<InstanceType<typeof Live2DCanvas>>()
const live2dModelRef = ref<InstanceType<typeof Live2DModel>>()
const activeCursorPosition = ref<Live2DEyeFocusSource | null>(null)
let clearCursorFocusTimeout: ReturnType<typeof setTimeout> | undefined

const {
  live2dMotionDriver,
  live2dEyeTracking,
  live2dFocusSmoothing,
  live2dFocusHeadStrength,
  live2dFocusEyeStrength,
  live2dIdleAnimationEnabled,
  live2dForceIdleEyeAnimation,
  live2dAutoBlinkEnabled,
  live2dForceAutoBlinkEnabled,
  live2dExpressionEnabled,
  live2dMaxFps,
  live2dRenderScale,
  live2dShadowEnabled,
} = storeToRefs(useSettingsLive2d())
const universalMotionEnabled = computed(() => live2dMotionDriver.value === 'universal')
const magicMotionEnabled = computed(() => live2dMotionDriver.value === 'magic')
const {
  screenAmbientLightBacklight,
  screenAmbientLightBaseCurve,
  screenAmbientLightColorBoost,
  screenAmbientLightDarkBase,
  screenAmbientLightLocalShare,
  screenAmbientLightEnabled,
  screenAmbientLightMode,
  screenAmbientLightSquint,
  screenAmbientLightStrength,
  screenAmbientLightTint,
  screenAmbientLightTranslucentWrap,
  screenAmbientLightWrapDiffuse,
  screenAmbientLightWrapIntensity,
  screenAmbientLightWrapSaturation,
} = storeToRefs(useSettingsScreenAmbientLight())
const {
  active: screenAmbientLightActive,
  environment: screenAmbientLightEnvironment,
  subject: screenAmbientLightSubject,
} = storeToRefs(useScreenAmbientLightEnvironment())
const screenAmbientLightFilterOptions = computed(() => ({
  darkBase: screenAmbientLightDarkBase.value,
  baseCurve: screenAmbientLightBaseCurve.value,
  localShare: screenAmbientLightLocalShare.value,
  tint: screenAmbientLightTint.value,
  colorBoost: screenAmbientLightColorBoost.value,
  wrapIntensity: screenAmbientLightWrapIntensity.value,
  wrapSaturation: screenAmbientLightWrapSaturation.value,
  wrapDiffuse: screenAmbientLightWrapDiffuse.value,
  backlight: screenAmbientLightBacklight.value,
  translucentWrap: screenAmbientLightTranslucentWrap.value,
}))
const mouseFocus = useLive2DEyeFocusFor({
  canvas: () => live2dCanvasRef.value?.canvasElement(),
  model: () => ({
    normalizedScale: live2dModelRef.value?.modelNormalizeParams.scale ?? 1,
    modelWidth: live2dModelRef.value?.initialModelWidth ?? 1000,
    modelHeight: live2dModelRef.value?.initialModelHeight ?? 1000,
  }),
  source: activeCursorPosition,
})
watch(() => props.cursorPosition, (cursorPosition) => {
  activeCursorPosition.value = cursorPosition ? { ...cursorPosition } : null
  if (clearCursorFocusTimeout)
    clearTimeout(clearCursorFocusTimeout)
  clearCursorFocusTimeout = setTimeout(() => {
    activeCursorPosition.value = null
  }, 1000)
})

const touchGestures = createLive2DTouchGestureTracker()

function touchSampleOf(event: PointerEvent) {
  const rect = live2dCanvasRef.value?.canvasElement()?.getBoundingClientRect()
  const hit = rect
    ? live2dModelRef.value?.touchAt({
        x: (event.clientX - rect.left) * live2dRenderScale.value,
        y: (event.clientY - rect.top) * live2dRenderScale.value,
      })
    : undefined
  return { x: event.clientX, y: event.clientY, atMs: event.timeStamp, hit }
}

function emitTouch(touch: Live2DTouch | undefined) {
  if (touch)
    emit('touch', touch)
}

// One gesture at a time. `isPrimary` holds for each pointer type, so a mouse and a touch can both be primary.
// A new press during a gesture is ignored, and pointer capture makes sure the release of the gesture arrives.
const gesturePointerId = ref<number>()
const documentVisibility = useDocumentVisibility()
const canvasVisible = useElementVisibility(() => live2dCanvasRef.value?.canvasElement())
// Windows can report a hidden document when a capture continues on another virtual desktop.
const useWindowLifecycle = isElectronWindow(window) && window.platform === 'win32'
const renderingPaused = computed(() => props.paused || !canvasVisible.value
  || (!useWindowLifecycle && documentVisibility.value === 'hidden'))
const active = computed(() => props.speechActive
  || gesturePointerId.value !== undefined
  || !!live2dModelRef.value?.motionActive)
const { maxFps, noteActivity } = useLive2DFrameRate(live2dMaxFps, active)

/** True when the press of the current gesture landed on the character. */
let gestureOnCharacter = false

function endGesture() {
  gesturePointerId.value = undefined
  gestureOnCharacter = false
}

function cancelGesture() {
  endGesture()
  touchGestures.cancel()
}

// A paused stage does not advance the motion clock, so a reaction would wait and then play late.
watch(renderingPaused, (paused) => {
  if (paused)
    cancelGesture()
  else
    noteActivity()
})

useEventListener(() => live2dCanvasRef.value?.canvasElement(), 'pointerdown', (event: PointerEvent) => {
  if (renderingPaused.value || gesturePointerId.value !== undefined || !event.isPrimary || event.button !== 0)
    return
  gesturePointerId.value = event.pointerId
  try {
    (event.currentTarget as HTMLCanvasElement).setPointerCapture(event.pointerId)
  }
  catch {
    // A pointer that already ended cannot be captured. Its release does not come, and lostpointercapture ends the gesture.
  }
  const sample = touchSampleOf(event)
  gestureOnCharacter = !!sample.hit
  touchGestures.down(sample)
  // A tap is known only on release, about 100 ms later. The reaction starts on the press, so it does not lag.
  if (sample.hit)
    live2dModelRef.value?.react({ ...sample.hit, gesture: 'tap' })
})
useEventListener(() => live2dCanvasRef.value?.canvasElement(), 'pointermove', (event: PointerEvent) => {
  noteActivity()
  // The primary button is held while the pointer strokes.
  if (event.pointerId !== gesturePointerId.value || event.buttons % 2 !== 1)
    return
  const pat = touchGestures.move(touchSampleOf(event))
  if (pat)
    live2dModelRef.value?.react(pat)
  emitTouch(pat)
})
useEventListener(() => live2dCanvasRef.value?.canvasElement(), 'pointerup', (event: PointerEvent) => {
  if (event.pointerId !== gesturePointerId.value)
    return
  endGesture()
  const tap = touchGestures.up(touchSampleOf(event))
  if (tap)
    live2dModelRef.value?.playTouchMotion(tap.region)
  emitTouch(tap)
})
useEventListener(() => live2dCanvasRef.value?.canvasElement(), ['pointercancel', 'lostpointercapture'], (event: PointerEvent) => {
  if (event.pointerId === gesturePointerId.value)
    cancelGesture()
})
// A pan of the page cancels the pointer and ends the pat. Only a touch on the character holds the page.
// `touch-action: none` would also stop the scroll over the empty canvas. touchstart comes after pointerdown.
useEventListener(() => live2dCanvasRef.value?.canvasElement(), 'touchstart', (event: TouchEvent) => {
  if (gestureOnCharacter && event.cancelable)
    event.preventDefault()
}, { passive: false })

onUnmounted(() => {
  if (clearCursorFocusTimeout)
    clearTimeout(clearCursorFocusTimeout)
  if (!props.context)
    live2d.dispose()
})

watch([componentStateModel, componentStateCanvas], () => {
  componentState.value = (componentStateModel.value === 'mounted' && componentStateCanvas.value === 'mounted')
    ? 'mounted'
    : 'loading'
})

defineExpose({
  canvasElement: () => {
    return live2dCanvasRef.value?.canvasElement()
  },
  captureFrame: () => {
    return live2dCanvasRef.value?.captureFrame()
  },
  /**
   * The fitted model at view scale 1, in canvas pixels: its size and the y of its centre.
   * Framing code uses it to place a part of the model without knowing the fit rules.
   */
  modelFit: () => {
    const model = live2dModelRef.value
    if (!model?.initialModelHeight)
      return undefined
    return {
      width: model.modelNormalizeParams.scale * model.initialModelWidth,
      height: model.modelNormalizeParams.scale * model.initialModelHeight,
      centerY: model.modelNormalizeParams.y,
    }
  },
})
</script>

<template>
  <Screen v-slot="{ width, height }" class="relative">
    <Live2DCanvas
      ref="live2dCanvasRef"
      v-slot="{ app }"
      v-model:state="componentStateCanvas"
      :background-url="props.backgroundUrl"
      :width="width"
      :height="height"
      :resolution="live2dRenderScale"
      :max-fps="maxFps"
      @error="emit('error', $event)"
    >
      <Live2DModel
        ref="live2dModelRef"
        v-model:state="componentStateModel"
        :model-src="modelSrc"
        :model-id="modelId"
        :app="app"
        :audio-context="audioContext"
        :connect-speech="connectSpeech"
        :speech-active="speechActive"
        :width="width"
        :height="height"
        :paused="renderingPaused"
        :focus-at="mouseFocus"
        :eye-tracking="universalMotionEnabled && live2dEyeTracking"
        :eye-focus-source-active="!!activeCursorPosition"
        :focus-smoothing="live2dFocusSmoothing"
        :focus-head-strength="live2dFocusHeadStrength"
        :focus-eye-strength="live2dFocusEyeStrength"
        :focus-bias="magicMotionEnabled && live2dEyeTracking"
        :theme-colors-hue="themeColorsHue"
        :theme-colors-hue-dynamic="themeColorsHueDynamic"
        :live2d-idle-animation-enabled="universalMotionEnabled && live2dIdleAnimationEnabled"
        :live2d-force-idle-eye-animation="universalMotionEnabled && live2dForceIdleEyeAnimation"
        :live2d-auto-blink-enabled="live2dAutoBlinkEnabled"
        :live2d-force-auto-blink-enabled="live2dForceAutoBlinkEnabled"
        :live2d-expression-enabled="live2dExpressionEnabled"
        :live2d-shadow-enabled="live2dShadowEnabled"
        :screen-ambient-light-active="screenAmbientLightEnabled && screenAmbientLightActive"
        :screen-ambient-light-filter-options="screenAmbientLightFilterOptions"
        :screen-ambient-light-environment="screenAmbientLightEnvironment"
        :screen-ambient-light-subject="screenAmbientLightSubject"
        :screen-ambient-light-mode="screenAmbientLightMode"
        :screen-ambient-light-strength="screenAmbientLightStrength"
        :screen-ambient-light-squint="screenAmbientLightSquint"
        @activity="noteActivity"
        @error="emit('error', $event)"
      />
      <Live2DPresenceBubble
        v-if="app"
        :app="app"
        :head-anchor="() => live2dModelRef?.headAnchor()"
        :state="props.presence"
        :width="width"
        :height="height"
        :resolution="live2dRenderScale"
      />
    </Live2DCanvas>
  </Screen>
</template>
