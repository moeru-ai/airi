<script setup lang="ts">
import type { ModelViewerFraming, ModelViewerQuery } from './protocol'

import { createContext } from '@moeru/eventa/adapters/window-message'
import { errorMessageFrom } from '@moeru/std'
import { removeDisplayModelSettings, setActiveDisplayModelForSettings } from '@proj-airi/stage-shared/storage'
import { createLive2D, Live2DScene, useL2dViewControl } from '@proj-airi/stage-ui-live2d'
import { ThreeScene, useModelStore, useThreeViewControl } from '@proj-airi/stage-ui-three'
import { Emotion, EMOTION_VRMExpressionName_value } from '@proj-airi/stage-ui/constants/emotions'
import { useWindowSize } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { MathUtils, Vector3 } from 'three'
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'

import * as v from 'valibot'

import {
  modelViewerBackgroundSchema,
  modelViewerChannel,
  modelViewerExpressionSchema,
  modelViewerExpressionsEvent,
  modelViewerFailedEvent,
  modelViewerFramingSchema,
  modelViewerPlayExpressionEvent,
  modelViewerPlayMouthTestEvent,
  modelViewerProgressEvent,
  modelViewerQuerySchema,
  modelViewerReadyEvent,
  modelViewerSetBackgroundEvent,
  modelViewerSetFramingEvent,
} from './protocol'
import { SpeechTestSignal } from './speech-test-signal'

const parsedQuery = v.safeParse(modelViewerQuerySchema, Object.fromEntries(new URLSearchParams(window.location.search)))
const query: ModelViewerQuery | undefined = parsedQuery.success ? parsedQuery.output : undefined

// The events carry no private data, so the viewer talks to any embedding page.
const parentRuntime = createContext({
  channel: modelViewerChannel,
  currentWindow: window,
  targetWindow: () => window.parent,
  expectedSource: () => window.parent,
})
const parent = parentRuntime.context

/** Paints one colour as the scene behind the model. The renderers draw it inside the canvas, outside tone mapping. */
function solidColorUrl(color: string): string {
  const canvas = document.createElement('canvas')
  canvas.width = 4
  canvas.height = 4
  const context = canvas.getContext('2d')!
  context.fillStyle = color
  context.fillRect(0, 0, canvas.width, canvas.height)
  return canvas.toDataURL('image/png')
}

async function modelIdOf(src: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(src))
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  return `model-viewer-${hex.slice(0, 32)}`
}

const backgroundUrl = ref(solidColorUrl(query?.background ?? '#f5f5f5'))
const modelId = ref('')
const modelSrc = ref('')
const speechActive = ref(false)
const speech = shallowRef<SpeechTestSignal>()
const live2d = createLive2D()
const vrmScene = ref<InstanceType<typeof ThreeScene>>()
const live2dScene = ref<InstanceType<typeof Live2DScene>>()
const live2dState = ref<'pending' | 'loading' | 'mounted'>('pending')
const framing = ref<ModelViewerFraming>('full')
const { width: canvasWidth, height: canvasHeight } = useWindowSize()
// A load that failed never reports ready, even when a renderer marks itself mounted afterwards.
let lifecycle: 'loading' | 'ready' | 'failed' = 'loading'

function fail(error: unknown) {
  console.error('[model-viewer]', error)
  if (lifecycle === 'failed')
    return
  lifecycle = 'failed'
  parent.emit(modelViewerFailedEvent, { message: errorMessageFrom(error) ?? 'The model did not load.' })
}

/** Reads the file with progress. The Live2D loader takes a zip only from a blob URL or a `.zip` path. */
async function download(src: string): Promise<Blob> {
  const response = await fetch(src)
  if (!response.ok || !response.body)
    throw new Error(`The model file answered ${response.status}.`)
  const total = Number(response.headers.get('content-length')) || 0
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let loaded = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done)
      break
    chunks.push(value)
    loaded += value.byteLength
    if (total)
      parent.emit(modelViewerProgressEvent, { ratio: loaded / total })
  }
  return new Blob(chunks as BlobPart[], { type: 'application/zip' })
}

async function start(current: ModelViewerQuery) {
  const id = await modelIdOf(current.src)
  const scope = current.format === 'vrm' ? 'three' : 'live2d'
  // A viewer always opens at the app defaults, not at the view a visitor left last time.
  removeDisplayModelSettings(id)
  setActiveDisplayModelForSettings(scope, id)
  speech.value = new SpeechTestSignal()
  modelId.value = id
  modelSrc.value = current.format === 'vrm'
    ? current.src
    : URL.createObjectURL(await download(current.src))
}

if (query)
  start(query).catch(fail)
else
  fail(new Error('The page needs an https `src` and a `format` of vrm or live2d.'))

onBeforeUnmount(() => {
  parentRuntime.dispose()
  speech.value?.dispose()
  if (modelSrc.value.startsWith('blob:'))
    URL.revokeObjectURL(modelSrc.value)
})

// === VRM ===

/** The expressions that AIRI plays on a VRM model while it chats. */
const vrmExpressions = [...new Set(Object.values(Emotion)
  .map(emotion => EMOTION_VRMExpressionName_value[emotion])
  .filter(name => name !== EMOTION_VRMExpressionName_value[Emotion.Neutral]))]

const modelStore = useModelStore()
const { scenePhase, modelOrigin, modelSize, eyeHeight, cameraFOV, cameraPosition } = storeToRefs(modelStore)
const vrmView = useThreeViewControl()

/**
 * Frames the model with the view controls of the app: the model moves up or down, and the camera sits in front of it.
 *
 * The model origin of the app sits a fifth of the height above the centre of the model box (`VRMModel.vue`).
 * Each framing names the height on the model to centre and how much of the model to show.
 * The full framing also fits the width of the model box, so a narrow canvas does not cut the arms.
 */
function frameVrm(next: ModelViewerFraming) {
  const height = modelSize.value.y
  const origin = modelOrigin.value
  const bottom = origin.y - height * 0.7
  const framings: Record<ModelViewerFraming, { center: number, extent: number, width: number }> = {
    full: { center: bottom + height * 0.5, extent: height * 1.1, width: modelSize.value.x * 1.1 },
    half: { center: bottom + height * 0.74, extent: height * 0.6, width: 0 },
    face: { center: eyeHeight.value - height * 0.01, extent: height * 0.2, width: 0 },
  }
  const view = framings[next]
  const halfFov = Math.tan(MathUtils.degToRad(cameraFOV.value) / 2)
  const aspect = canvasHeight.value ? canvasWidth.value / canvasHeight.value : 1
  const distance = Math.max((view.extent / 2) / halfFov, (view.width / 2) / (halfFov * aspect))
  // The direction of the first camera of the app, slightly above and to the side (`VRMModel.vue`).
  // Returning to it undoes an orbit, so each framing faces the model.
  const direction = new Vector3(modelSize.value.x / 16, height / 8, -(height / 3) / halfFov).normalize()
  vrmView.set('y', origin.y - view.center)
  // The position and the distance agree, so the camera ends in the same place whichever watcher runs first.
  cameraPosition.value = {
    x: origin.x + direction.x * distance,
    y: origin.y + direction.y * distance,
    z: origin.z + direction.z * distance,
  }
  vrmView.set('cameraDistance', distance)
}

watch(scenePhase, (phase) => {
  if (query?.format !== 'vrm' || phase !== 'mounted' || lifecycle !== 'loading')
    return
  frameVrm(framing.value)
  lifecycle = 'ready'
  parent.emit(modelViewerReadyEvent, { expressions: vrmExpressions })
})

// === Live2D ===

const live2dView = useL2dViewControl()
const live2dExpressions = computed(() => live2d.expressions.enabled.value.map(expression => expression.name))

/**
 * Frames the model with the view controls of the app.
 *
 * `modelFit` gives the fitted model at scale 1, so the framing holds for any canvas shape.
 * `y` is a percentage of the canvas height. A positive value moves the model up.
 * The face sits about 21% down the model box, measured on the default view of Live2D models.
 */
function frameLive2d(next: ModelViewerFraming) {
  const fit = live2dScene.value?.modelFit()
  const canvas = canvasHeight.value
  if (!fit || !canvas || !canvasWidth.value)
    return
  const height = fit.height / canvas
  const width = fit.width / canvasWidth.value
  const center = fit.centerY / canvas
  const faceShare = 0.215
  const fullScale = 0.94 / Math.max(height, width)
  const faceScale = Math.min(3, 4.4 / height)
  const framings: Record<ModelViewerFraming, { y: number, scale: number }> = {
    full: { y: (center - 0.5) * 100, scale: fullScale },
    half: { y: 0, scale: 1 },
    face: { y: -(faceScale * height * (0.5 - faceShare) + 0.5 - center) * 100, scale: faceScale },
  }
  const view = framings[next]
  live2dView.set('x', 0)
  live2dView.set('y', view.y)
  live2dView.set('scale', view.scale)
}

watch(live2dState, (state) => {
  if (query?.format !== 'live2d' || state !== 'mounted' || !modelSrc.value || lifecycle !== 'loading')
    return
  frameLive2d(framing.value)
  lifecycle = 'ready'
  parent.emit(modelViewerReadyEvent, { expressions: live2dExpressions.value })
})

watch(live2dExpressions, (expressions) => {
  if (lifecycle === 'ready')
    parent.emit(modelViewerExpressionsEvent, { expressions })
})

function applyFraming() {
  if (query?.format === 'vrm')
    frameVrm(framing.value)
  else
    frameLive2d(framing.value)
}

// The framings depend on the canvas shape, so a resized iframe frames the model again.
// Live2D waits for its renderer to fit the model to the new canvas, so it watches the fit instead of the window.
watch([canvasWidth, canvasHeight], () => {
  if (lifecycle === 'ready' && query?.format === 'vrm')
    frameVrm(framing.value)
})
watch(() => {
  const fit = live2dScene.value?.modelFit()
  return fit && `${fit.width}:${fit.height}:${fit.centerY}`
}, () => {
  if (lifecycle === 'ready' && query?.format === 'live2d')
    frameLive2d(framing.value)
})

// === Commands ===

async function playMouthTest() {
  if (!speech.value || speechActive.value)
    return
  speechActive.value = true
  try {
    await speech.value.play()
  }
  finally {
    speechActive.value = false
  }
}

parent.on(modelViewerSetBackgroundEvent, (event) => {
  const parsed = v.safeParse(modelViewerBackgroundSchema, event.body)
  if (parsed.success)
    backgroundUrl.value = solidColorUrl(parsed.output.color)
})

parent.on(modelViewerSetFramingEvent, (event) => {
  const parsed = v.safeParse(modelViewerFramingSchema, event.body)
  if (!parsed.success)
    return
  framing.value = parsed.output.framing
  applyFraming()
})

parent.on(modelViewerPlayExpressionEvent, (event) => {
  const parsed = v.safeParse(modelViewerExpressionSchema, event.body)
  if (!parsed.success)
    return
  if (query?.format === 'vrm')
    vrmScene.value?.setExpression(parsed.output.name, 1)
  else
    void live2d.expressions.execute({ name: parsed.output.name, duration: 3 })
})

parent.on(modelViewerPlayMouthTestEvent, () => {
  playMouthTest().catch(error => console.error('[model-viewer] mouth test', error))
})
</script>

<template>
  <div class="h-full w-full">
    <ThreeScene
      v-if="query?.format === 'vrm' && modelId"
      ref="vrmScene"
      class="h-full w-full"
      :model-id="modelId"
      :model-src="modelSrc"
      :background-url="backgroundUrl"
      :audio-context="speech?.context"
      :connect-speech="speech?.connect"
      :speech-active="speechActive"
      @load-model-progress="(value: number) => parent.emit(modelViewerProgressEvent, { ratio: value / 100 })"
      @error="fail"
    />
    <Live2DScene
      v-else-if="query?.format === 'live2d' && modelSrc"
      ref="live2dScene"
      v-model:model-state="live2dState"
      class="h-full w-full"
      :context="live2d"
      :model-id="modelId"
      :model-src="modelSrc"
      :background-url="backgroundUrl"
      :audio-context="speech?.context"
      :connect-speech="speech?.connect"
      :speech-active="speechActive"
      @error="fail"
    />
  </div>
</template>
