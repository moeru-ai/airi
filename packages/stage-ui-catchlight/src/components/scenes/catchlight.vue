<script setup lang="ts">
import type { HitTester, LipSync } from '@catchlight/player'
import type { PresenceBubbleState } from '@proj-airi/stage-shared'

import { encodeImage, Player, startLipSync } from '@catchlight/player'
import { coverRect } from '@proj-airi/stage-shared'
import { Screen } from '@proj-airi/ui'
import { clamp, random } from 'es-toolkit'
import { storeToRefs } from 'pinia'
import { nextTick, onMounted, onUnmounted, ref, shallowRef, useTemplateRef, watch } from 'vue'

import CatchlightPresenceBubble from './catchlight-presence-bubble.vue'

import { useCatchlight } from '../../stores/catchlight'
import { catchlightIdlePool, nextCatchlightIdleClip } from '../../utils/catchlight-idle'
import { loadCatchlightRuntime } from '../../utils/catchlight-runtime'

const props = withDefaults(defineProps<{
  modelSrc?: string
  paused?: boolean
  /** In client coordinates. */
  cursorPosition?: { x: number, y: number }
  backgroundUrl?: string | null
  audioContext?: AudioContext
  /** Connects a node to the played speech and returns the disconnection. */
  connectSpeech?: (node: AudioNode) => () => void
  presence?: PresenceBubbleState
}>(), {
  paused: false,
})

const emit = defineEmits<{
  error: [value: unknown]
  touch: [value: { region: 'body' | 'head', gesture: 'tap' }]
}>()

/** Margin around the model at scale 1, as a fraction of the model size. */
const FRAME_PADDING = 0.05
/** The VRM renderer uses the same time. */
const EMOTION_HOLD_SECONDS = 3
const POINTER_IDLE_MS = 3000
/**
 * An idle clip starts and ends at the rest pose with no speed. The pose stays near the rest
 * pose for this time, so a change of clip at a check shows no jump.
 */
const IDLE_LOOP_CHECK_MS = 100
const EYE_GAZE_CONTROLS = {
  x: ['eye_left_gaze_x', 'eye_right_gaze_x'],
  y: ['eye_left_gaze_y', 'eye_right_gaze_y'],
}
/** Small eye movements of a character that looks at nothing. A gaze control goes from -1 to 1. */
const SACCADE = { rangeX: 0.3, rangeY: 0.15, minIntervalMs: 400, maxIntervalMs: 2200 }
/** The Live2D renderer uses the same limits. */
const TAP_MAX_TRAVEL_PX = 8
const TAP_MAX_DURATION_MS = 450

const componentState = defineModel<'pending' | 'loading' | 'mounted'>('state', { default: 'pending' })

const canvasRef = useTemplateRef<HTMLCanvasElement>('canvas')
const backgroundRef = useTemplateRef<HTMLImageElement>('background')
// NOTICE:
// A disposed player leaves a WebGL2 canvas without a usable context, so each load draws on a new canvas.
// Source: `Player.dispose` in @catchlight/player, "The canvas cannot be used again on WebGL2".
// Removal condition: the player can release a WebGL2 canvas for the next player.
const canvasGeneration = ref(0)
const player = shallowRef<Player>()
const hitTester = shallowRef<HitTester>()

const { position, scale, idleMode, idleClip, availableClips } = storeToRefs(useCatchlight())

let loadGeneration = 0
let pointerIdleTimer: ReturnType<typeof setTimeout> | undefined
let saccadeTimer: ReturnType<typeof setTimeout> | undefined
let idleLoopTimer: ReturnType<typeof setInterval> | undefined
let press: { x: number, y: number, atMs: number } | undefined

function applyFrame() {
  player.value?.frame(undefined, {
    padding: FRAME_PADDING,
    zoom: scale.value,
    offset: [position.value.x, position.value.y],
  })
}

function applyIdleClip() {
  clearInterval(idleLoopTimer)
  const current = player.value
  if (!current)
    return

  const pool = catchlightIdlePool(idleMode.value, idleClip.value, current.clips())
  const first = nextCatchlightIdleClip(pool)
  if (!first || !current.play(first)) {
    current.stop()
    return
  }
  if (pool.length < 2)
    return

  // The frame of a looping clip goes down only when the loop starts again.
  let lastFrame = 0
  idleLoopTimer = setInterval(() => {
    const playing = current.playing()
    if (!playing)
      return

    const looped = playing.frame < lastFrame
    lastFrame = playing.frame
    if (!looped)
      return

    const next = nextCatchlightIdleClip(pool, playing.name)
    if (next && current.play(next))
      lastFrame = 0
  }, IDLE_LOOP_CHECK_MS)
}

function setEyeGaze(current: Player, gaze: { x: number, y: number } | undefined) {
  for (const control of EYE_GAZE_CONTROLS.x)
    current.setControl(control, gaze?.x)
  for (const control of EYE_GAZE_CONTROLS.y)
    current.setControl(control, gaze?.y)
}

function moveEyes() {
  const current = player.value
  if (!current)
    return

  if (!props.paused) {
    setEyeGaze(current, {
      x: random(-SACCADE.rangeX, SACCADE.rangeX),
      y: random(-SACCADE.rangeY, SACCADE.rangeY),
    })
  }
  saccadeTimer = setTimeout(moveEyes, random(SACCADE.minIntervalMs, SACCADE.maxIntervalMs))
}

function startIdleGaze() {
  const current = player.value
  if (!current)
    return

  stopIdleGaze()
  current.lookAt()
  moveEyes()
}

function stopIdleGaze() {
  clearTimeout(pointerIdleTimer)
  clearTimeout(saccadeTimer)
  pointerIdleTimer = undefined
  saccadeTimer = undefined

  // A control with a value hides what `lookAt` gives the same control.
  if (player.value)
    setEyeGaze(player.value, undefined)
}

function followPointer() {
  const current = player.value
  const canvas = canvasRef.value
  if (!current || !canvas || !props.cursorPosition)
    return

  stopIdleGaze()
  const rect = canvas.getBoundingClientRect()
  current.lookAt(props.cursorPosition.x - rect.left, props.cursorPosition.y - rect.top)
  pointerIdleTimer = setTimeout(startIdleGaze, POINTER_IDLE_MS)
}

function disposePlayer() {
  stopIdleGaze()
  clearInterval(idleLoopTimer)
  const current = player.value
  hitTester.value = undefined
  // The lip sync watcher runs at this assignment. It must stop before the player is freed.
  player.value = undefined
  current?.dispose()
}

async function loadModel() {
  const generation = ++loadGeneration
  disposePlayer()

  const source = props.modelSrc
  if (!source) {
    componentState.value = 'pending'
    return
  }

  componentState.value = 'loading'

  try {
    canvasGeneration.value += 1
    await nextTick()
    const canvas = canvasRef.value
    if (!canvas)
      return

    const [runtime, bytes] = await Promise.all([
      loadCatchlightRuntime(),
      fetch(source).then((response) => {
        if (!response.ok)
          throw new Error(`Failed to fetch the Catchlight model: ${response.status} ${response.statusText}`)
        return response.arrayBuffer()
      }),
    ])
    if (generation !== loadGeneration)
      return

    const created = await Player.create(runtime, canvas, bytes, { background: 'transparent' })
    if (generation !== loadGeneration) {
      created.dispose()
      return
    }

    for (const warning of created.loadWarnings)
      console.warn('[stage-ui-catchlight]', warning)

    player.value = created
    availableClips.value = created.clips()
    created.setBlinking(true)
    applyFrame()
    applyIdleClip()
    if (props.paused)
      created.pause()
    startIdleGaze()

    // The promise rejects when the player is disposed first.
    void created.hitTester()
      .then((tester) => {
        if (player.value === created)
          hitTester.value = tester
      })
      .catch(() => undefined)

    componentState.value = 'mounted'
  }
  catch (error) {
    if (generation === loadGeneration)
      emit('error', error)
  }
}

watch(() => props.modelSrc, () => void loadModel())
onMounted(() => void loadModel())

onUnmounted(() => {
  loadGeneration += 1
  disposePlayer()
})

watch([position, scale], applyFrame, { deep: true })
watch([idleMode, idleClip], applyIdleClip)
watch(() => [props.cursorPosition?.x, props.cursorPosition?.y], followPointer)

watch(() => props.paused, (paused) => {
  if (paused)
    player.value?.pause()
  else
    player.value?.resume()
})

watch(
  [player, () => props.audioContext, () => props.connectSpeech],
  ([current, context, connect], _, onCleanup) => {
    if (!current || !context || !connect)
      return

    const tap = context.createGain()
    let active = true
    let lipSync: LipSync | undefined
    let disconnect: (() => void) | undefined

    onCleanup(() => {
      active = false
      lipSync?.stop()
      disconnect?.()
      tap.disconnect()
    })

    try {
      disconnect = connect(tap)
    }
    catch (error) {
      console.error('[stage-ui-catchlight] Failed to connect the lip sync to the speech.', error)
      return
    }

    void startLipSync(current, tap)
      .then((started) => {
        if (active)
          lipSync = started
        else
          started.stop()
      })
      .catch(error => console.error('[stage-ui-catchlight] Failed to start the lip sync.', error))
  },
  // The cleanup must run before `disposePlayer` frees the player.
  { immediate: true, flush: 'sync' },
)

function setEmotion(emotion: string, intensity = 1) {
  const current = player.value
  if (!current)
    return

  const shown = emotion !== 'neutral'
    && current.express(emotion, { weight: clamp(intensity, 0, 1), hold: EMOTION_HOLD_SECONDS })
  if (!shown)
    current.express(undefined)
}

/** Draws the background and the model into one PNG. The canvas itself gives no pixels on WebGPU. */
async function captureFrame(): Promise<Blob | null> {
  const current = player.value
  if (!current)
    return null

  const image = await current.capture()
  const background = backgroundRef.value
  if (!background?.complete || !background.naturalWidth)
    return encodeImage(image)

  const canvas = document.createElement('canvas')
  canvas.width = image.width
  canvas.height = image.height
  const context = canvas.getContext('2d')
  if (!context)
    return encodeImage(image)

  const cover = coverRect(
    { width: image.width, height: image.height },
    { width: background.naturalWidth, height: background.naturalHeight },
  )
  context.drawImage(background, cover.x, cover.y, cover.width, cover.height)
  context.drawImage(await createImageBitmap(image), 0, 0)

  return new Promise(resolve => canvas.toBlob(resolve))
}

/** Returns `undefined` until the model is ready to answer. */
function isModelAtClientPoint(clientX: number, clientY: number, radius = 0): boolean | undefined {
  const tester = hitTester.value
  const canvas = canvasRef.value
  if (!tester || !canvas)
    return undefined

  const rect = canvas.getBoundingClientRect()
  return tester.hit(clientX - rect.left, clientY - rect.top, radius)
}

function handlePointerDown(event: PointerEvent) {
  press = event.isPrimary && event.button === 0
    ? { x: event.offsetX, y: event.offsetY, atMs: event.timeStamp }
    : undefined
}

function handlePointerUp(event: PointerEvent) {
  const start = press
  press = undefined
  if (!start)
    return

  const travel = Math.hypot(event.offsetX - start.x, event.offsetY - start.y)
  if (travel > TAP_MAX_TRAVEL_PX || event.timeStamp - start.atMs > TAP_MAX_DURATION_MS)
    return

  const frontPart = hitTester.value?.touch(start.x, start.y)?.parts[0]
  if (frontPart)
    emit('touch', { region: frontPart.zones.includes('head') ? 'head' : 'body', gesture: 'tap' })
}

defineExpose({
  canvasElement: () => canvasRef.value ?? undefined,
  captureFrame,
  setEmotion,
  isModelAtClientPoint,
})
</script>

<template>
  <Screen :class="['relative']">
    <img
      v-if="backgroundUrl"
      ref="background"
      :src="backgroundUrl"
      crossorigin="anonymous"
      alt=""
      :class="['pointer-events-none absolute inset-0 h-full w-full object-cover']"
    >
    <canvas
      :key="canvasGeneration"
      ref="canvas"
      :class="['relative h-full w-full']"
      @pointerdown="handlePointerDown"
      @pointerup="handlePointerUp"
      @pointercancel="press = undefined"
    />
    <CatchlightPresenceBubble v-if="player && presence" :player="player" :state="presence" />
  </Screen>
</template>
