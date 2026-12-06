<script setup lang="ts">
import type { PresenceBubbleState } from '@proj-airi/stage-shared'

import { Screen } from '@proj-airi/ui'
import { Layer2DPlayer } from 'layer2d-player'
import { storeToRefs } from 'pinia'
import { nextTick, onMounted, onUnmounted, ref, shallowRef, useTemplateRef, watch } from 'vue'

import Layer2DPresenceBubble from './layer2d-presence-bubble.vue'

import { useLayer2D } from '../../stores/layer2d'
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
const backgroundRef = useTemplateRef<HTMLImageElement>('background')
const canvasGeneration = ref(0)
const player = shallowRef<Layer2DPlayer>()

const { position, scale, view, idleEnabled, availableViews } = storeToRefs(useLayer2D())

let loadGeneration = 0
let press: { x: number, y: number, atMs: number } | undefined

function applyFrame() {
  player.value?.setFrame({
    zoom: scale.value,
    offset: [position.value.x, position.value.y],
  })
}

function applyView() {
  player.value?.setView(view.value)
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
    })
    if (generation !== loadGeneration) {
      created.dispose()
      return
    }

    player.value = created
    availableViews.value = created.views()
    applyView()
    applyFrame()
    applyIdle()
    if (props.paused)
      created.pause()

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
watch(view, applyView)
watch(idleEnabled, applyIdle)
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

  return await current.capture({ background: backgroundRef.value })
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
    <Layer2DPresenceBubble v-if="player && presence" :player="player" :state="presence" />
  </Screen>
</template>
