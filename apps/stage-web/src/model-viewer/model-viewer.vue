<script setup lang="ts">
import type { ModelViewerCommand, ModelViewerEvent, ModelViewerEventMessage, ModelViewerFraming, ModelViewerQuery } from './protocol'

import { errorMessageFrom } from '@moeru/std'
import { removeDisplayModelSettings, setActiveDisplayModelForSettings } from '@proj-airi/stage-shared/storage'
import { createLive2D, Live2DScene, useFitModel, useL2dViewControl } from '@proj-airi/stage-ui-live2d'
import { ThreeScene, useModelStore, useThreeViewControl } from '@proj-airi/stage-ui-three'
import { Emotion, EMOTION_VRMExpressionName_value } from '@proj-airi/stage-ui/constants/emotions'
import { useEventListener, useWindowSize } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { MathUtils, Vector3 } from 'three'
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'

import * as v from 'valibot'

import { modelViewerChannel, modelViewerCommandSchema, modelViewerQuerySchema } from './protocol'
import { SpeechTestSignal } from './speech-test-signal'

const parsedQuery = v.safeParse(modelViewerQuerySchema, Object.fromEntries(new URLSearchParams(window.location.search)))
const query: ModelViewerQuery | undefined = parsedQuery.success ? parsedQuery.output : undefined

function send(event: ModelViewerEvent) {
  const message: ModelViewerEventMessage = { channel: modelViewerChannel, event }
  // The events carry no private data, so any embedding page can read them.
  window.parent.postMessage(message, '*')
}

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
const live2dState = ref<'pending' | 'loading' | 'mounted'>('pending')
// A load that failed never reports ready, even when a renderer marks itself mounted afterwards.
let lifecycle: 'loading' | 'ready' | 'failed' = 'loading'

function fail(error: unknown) {
  console.error('[model-viewer]', error)
  if (lifecycle === 'failed')
    return
  lifecycle = 'failed'
  send({ type: 'failed', message: errorMessageFrom(error) ?? 'The model did not load.' })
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
      send({ type: 'progress', ratio: loaded / total })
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
 * Each framing names the height on the model to centre and how much of the height to show.
 */
function frameVrm(framing: ModelViewerFraming) {
  const height = modelSize.value.y
  const origin = modelOrigin.value
  const bottom = origin.y - height * 0.7
  const framings: Record<ModelViewerFraming, { center: number, extent: number }> = {
    full: { center: bottom + height * 0.5, extent: height * 1.1 },
    half: { center: bottom + height * 0.74, extent: height * 0.6 },
    face: { center: eyeHeight.value - height * 0.01, extent: height * 0.2 },
  }
  const next = framings[framing]
  const distance = (next.extent / 2) / Math.tan(MathUtils.degToRad(cameraFOV.value) / 2)
  // The direction of the first camera of the app, slightly above and to the side (`VRMModel.vue`).
  // Returning to it undoes an orbit, so each framing faces the model.
  const direction = new Vector3(modelSize.value.x / 16, height / 8, -(height / 3) / Math.tan(MathUtils.degToRad(cameraFOV.value) / 2)).normalize()
  vrmView.set('y', origin.y - next.center)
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
  frameVrm('full')
  lifecycle = 'ready'
  send({ type: 'ready', expressions: vrmExpressions })
})

// === Live2D ===

const live2dView = useL2dViewControl()
const live2dExpressions = computed(() => live2d.expressions.enabled.value.map(expression => expression.name))

watch(live2dState, (state) => {
  if (query?.format !== 'live2d' || state !== 'mounted' || !modelSrc.value || lifecycle !== 'loading')
    return
  frameLive2d('full')
  lifecycle = 'ready'
  send({ type: 'ready', expressions: live2dExpressions.value })
})

watch(live2dExpressions, (expressions) => {
  if (lifecycle === 'ready')
    send({ type: 'expressions', expressions })
})

/** Where the app starts the model centre, as a share of the canvas height. Narrow canvases start higher (`fit-model.ts`). */
const { width: canvasWidth, height: canvasHeight } = useWindowSize()
const live2dFit = useFitModel(() => ({ width: canvasWidth.value, height: canvasHeight.value }), { width: 1, height: 1 })
const live2dStart = computed(() => canvasHeight.value ? live2dFit.value.y / canvasHeight.value : 1)

/**
 * Frames the model with the view controls of the app.
 *
 * At scale `s` the app fits the model to `2s` canvas heights, centred at `live2dStart` of the height (`fit-model.ts`).
 * `y` is a percentage of the canvas height. A positive value moves the model up.
 * The face sits about 21% down the model box, measured on the default upper-half view.
 */
function frameLive2d(framing: ModelViewerFraming) {
  const start = live2dStart.value
  const faceScale = 2.2
  const framings: Record<ModelViewerFraming, { y: number, scale: number }> = {
    full: { y: (start - 0.5) * 100, scale: 0.48 },
    half: { y: 0, scale: 1 },
    face: { y: -(faceScale * (1 - 2 * 0.215) + 0.5 - start) * 100, scale: faceScale },
  }
  const next = framings[framing]
  live2dView.set('x', 0)
  live2dView.set('y', next.y)
  live2dView.set('scale', next.scale)
}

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

function run(command: ModelViewerCommand) {
  switch (command.type) {
    case 'set-background':
      backgroundUrl.value = solidColorUrl(command.color)
      break
    case 'set-framing':
      if (query?.format === 'vrm')
        frameVrm(command.framing)
      else
        frameLive2d(command.framing)
      break
    case 'play-expression':
      if (query?.format === 'vrm')
        vrmScene.value?.setExpression(command.name, 1)
      else
        void live2d.expressions.execute({ name: command.name, duration: 3 })
      break
    case 'play-mouth-test':
      playMouthTest().catch(error => console.error('[model-viewer] mouth test', error))
      break
  }
}

useEventListener(window, 'message', (event: MessageEvent) => {
  if (event.source !== window.parent)
    return
  const parsed = v.safeParse(modelViewerCommandSchema, event.data)
  if (parsed.success)
    run(parsed.output.command)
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
      @load-model-progress="(value: number) => send({ type: 'progress', ratio: value / 100 })"
      @error="fail"
    />
    <Live2DScene
      v-else-if="query?.format === 'live2d' && modelSrc"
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
