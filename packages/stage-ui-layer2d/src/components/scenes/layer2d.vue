<script setup lang="ts">
import type { PresenceBubbleState } from '@proj-airi/stage-shared'

import type { Layer2DBackgroundCompositor } from '../../utils/layer2d-background'

import { Screen } from '@proj-airi/ui'
import { useResizeObserver } from '@vueuse/core'
import { Layer2DPlayer } from 'layer2d-player'
import { storeToRefs } from 'pinia'
import { nextTick, onMounted, onUnmounted, ref, shallowRef, useTemplateRef, watch } from 'vue'

import Layer2DPresenceBubble from './layer2d-presence-bubble.vue'

import { useLayer2D } from '../../stores/layer2d'
import { createLayer2DBackgroundCompositor } from '../../utils/layer2d-background'
import { resolveLayer2DExpression } from '../../utils/layer2d-emotions'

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

/** The VRM renderer uses the same hold time. */
const EMOTION_HOLD_SECONDS = 3
/** The Live2D renderer uses the same tap limits. */
const TAP_MAX_TRAVEL_PX = 8
const TAP_MAX_DURATION_MS = 450

const componentState = defineModel<'pending' | 'loading' | 'mounted'>('state', { default: 'pending' })

const canvasRef = useTemplateRef<HTMLCanvasElement>('canvas')
const canvasGeneration = ref(0)
const player = shallowRef<Layer2DPlayer>()

const { position, scale, view, idleEnabled, availableViews } = storeToRefs(useLayer2D())

let loadGeneration = 0
let press: { x: number, y: number, atMs: number } | undefined
let backgroundCompositor: Layer2DBackgroundCompositor | undefined
let rafId: number | undefined
let lastFrameMs = 0

function drawFrame(dt: number) {
  const current = player.value
  if (!current)
    return

  current.renderFrame(dt)
  backgroundCompositor?.draw()
}

function stopLoop() {
  if (rafId !== undefined) {
    cancelAnimationFrame(rafId)
    rafId = undefined
  }
}

function startLoop() {
  if (rafId !== undefined || !player.value || props.paused)
    return

  lastFrameMs = performance.now()
  const tick = (now: number) => {
    if (!player.value || props.paused) {
      rafId = undefined
      return
    }
    const dt = Math.min(0.05, Math.max(0.001, (now - lastFrameMs) / 1000))
    lastFrameMs = now
    drawFrame(dt)
    rafId = requestAnimationFrame(tick)
  }
  rafId = requestAnimationFrame(tick)
}

async function syncBackground() {
  const current = player.value
  const compositor = backgroundCompositor
  if (!current || !compositor)
    return

  const url = props.backgroundUrl
  if (!url) {
    compositor.setImage(null)
    drawFrame(0)
    return
  }

  let image: HTMLImageElement
  try {
    image = new Image()
    image.crossOrigin = 'anonymous'
    image.src = url
    await image.decode()
  }
  catch {
    return
  }

  if (props.backgroundUrl !== url || player.value !== current || backgroundCompositor !== compositor)
    return

  compositor.setImage(image)
  drawFrame(0)
}

function applyFrame() {
  player.value?.setFrame({
    zoom: scale.value,
    offset: [position.value.x, position.value.y],
  })
  if (props.paused)
    drawFrame(0)
}

function applyView() {
  player.value?.setView(view.value)
  if (props.paused)
    drawFrame(0)
}

function applyIdle() {
  player.value?.setIdle(idleEnabled.value)
}

function followPointer() {
  const current = player.value
  if (!current || !props.cursorPosition)
    return

  current.lookAt(props.cursorPosition.x, props.cursorPosition.y)
}

function disposePlayer() {
  stopLoop()
  backgroundCompositor?.dispose()
  backgroundCompositor = undefined
  const current = player.value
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

    const created = await Layer2DPlayer.create(canvas, source, {
      background: 'transparent',
      view: view.value,
      idle: idleEnabled.value,
      blinking: true,
      autoStart: false,
    })
    if (generation !== loadGeneration) {
      created.dispose()
      return
    }

    backgroundCompositor = createLayer2DBackgroundCompositor(created.engine.gl)
    player.value = created
    availableViews.value = created.views()
    applyView()
    applyFrame()
    applyIdle()
    drawFrame(0)
    void syncBackground()
    if (!props.paused)
      startLoop()

    componentState.value = 'mounted'
  }
  catch (error) {
    if (generation === loadGeneration)
      emit('error', error)
  }
}

watch(() => props.modelSrc, () => void loadModel())
watch(() => props.backgroundUrl, () => void syncBackground())
onMounted(() => void loadModel())

onUnmounted(() => {
  loadGeneration += 1
  disposePlayer()
})

watch([position, scale], applyFrame, { deep: true })
watch(view, applyView)
watch(idleEnabled, applyIdle)
watch(() => [props.cursorPosition?.x, props.cursorPosition?.y], followPointer)

watch(() => props.paused, (paused) => {
  if (paused)
    stopLoop()
  else
    startLoop()
})

useResizeObserver(canvasRef, () => {
  if (props.paused)
    drawFrame(0)
})

watch(
  [player, () => props.audioContext, () => props.connectSpeech],
  ([current, context, connect], _, onCleanup) => {
    if (!current || !context || !connect)
      return

    const tap = context.createGain()
    let disconnectSpeech: (() => void) | undefined
    let disconnectLipSync: (() => void) | undefined

    onCleanup(() => {
      disconnectLipSync?.()
      disconnectSpeech?.()
      tap.disconnect()
    })

    try {
      disconnectSpeech = connect(tap)
      disconnectLipSync = current.connectSpeech(tap, { mode: 'phoneme' })
    }
    catch (error) {
      console.error('[stage-ui-layer2d] Failed to connect the lip sync to the speech.', error)
    }
  },
  // The cleanup must run before `disposePlayer` frees the player.
  { immediate: true, flush: 'sync' },
)

function setEmotion(emotion: string, _intensity = 1) {
  const current = player.value
  if (!current)
    return

  const expression = resolveLayer2DExpression(emotion, current.expressions())
  if (!expression) {
    current.express(null)
    return
  }

  current.express(expression, { holdSeconds: EMOTION_HOLD_SECONDS })
}

async function captureFrame(): Promise<Blob | null> {
  const current = player.value
  if (!current)
    return null

  return await current.capture()
}

function handlePointerDown(event: PointerEvent) {
  press = event.isPrimary && event.button === 0
    ? { x: event.clientX, y: event.clientY, atMs: event.timeStamp }
    : undefined
}

function handlePointerUp(event: PointerEvent) {
  const start = press
  press = undefined
  if (!start)
    return

  const travel = Math.hypot(event.clientX - start.x, event.clientY - start.y)
  if (travel > TAP_MAX_TRAVEL_PX || event.timeStamp - start.atMs > TAP_MAX_DURATION_MS)
    return

  const hit = player.value?.hitTest(start.x, start.y)
  if (hit)
    emit('touch', { region: hit.region, gesture: 'tap' })
}

defineExpose({
  canvasElement: () => canvasRef.value ?? undefined,
  captureFrame,
  setEmotion,
})
</script>

<template>
  <Screen :class="['relative']">
    <canvas
      :key="canvasGeneration"
      ref="canvas"
      :class="['relative h-full w-full']"
      @pointerdown="handlePointerDown"
      @pointerup="handlePointerUp"
      @pointercancel="press = undefined"
    />
    <Layer2DPresenceBubble v-if="player && presence" :player="player" :state="presence" />
  </Screen>
</template>
