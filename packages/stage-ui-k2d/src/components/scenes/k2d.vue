<script setup lang="ts">
import type { FrameProbe } from '../../runtime/alpha-reader'
import type { K2DEmotion } from '../../runtime/emotions'
import type { K2DSpeechSource } from '../../runtime/parameters'
import type { Overrides } from '../../runtime/settings'

import { computed, onBeforeUnmount, onMounted, useTemplateRef, watch } from 'vue'

import { StageInteraction } from '../../driver/interaction'
import { ScenePointer } from '../../driver/scene-pointer'
import { K2DStagePlayer } from '../../runtime/k2d-stage-player'
import { FrameClock, resolveSettings } from '../../runtime/settings'

const props = defineProps<{
  file: File
  paused?: boolean
  frameProbe?: FrameProbe
  settings?: Overrides
  speech?: K2DSpeechSource
  cursorPosition?: { x: number, y: number }
}>()
const emit = defineEmits<{
  error: [error: unknown]
  ready: [player: K2DStagePlayer]
  touch: [zone: 'pat' | 'cheek' | 'shoulder']
}>()
const state = defineModel<'pending' | 'loading' | 'mounted'>('state', { default: 'pending' })
const canvas = useTemplateRef('canvas')
let player: K2DStagePlayer | undefined
let motion = new StageInteraction()
let pointer: ScenePointer | undefined
let frameId: number | undefined
const clock = new FrameClock()
const values = computed(() => resolveSettings(props.settings))

function stop() {
  if (frameId !== undefined)
    cancelAnimationFrame(frameId)
  frameId = undefined
  clock.reset()
  pointer?.dispose()
  pointer = undefined
  props.speech?.reset()
}

function release() {
  stop()
  player?.dispose()
  player = undefined
  motion = new StageInteraction()
}

function fail(error: unknown) {
  release()
  state.value = 'pending'
  emit('error', error)
}

function tick(nowMs: number) {
  frameId = undefined
  if (!player || props.paused || document.hidden)
    return
  try {
    const delta = clock.sample(nowMs, values.value.maxFps)
    if (delta === undefined) {
      frameId = requestAnimationFrame(tick)
      return
    }
    player.update(delta)
    const reaction = player.draw(props.speech, motion)
    pointer?.afterDraw(player)
    props.frameProbe?.(player, nowMs, pointer?.pressed ?? false)
    if (reaction)
      emit('touch', reaction.zone)
    frameId = requestAnimationFrame(tick)
  }
  catch (error) {
    fail(error)
  }
}

function syncLoop() {
  stop()
  if (player && canvas.value && !props.paused && !document.hidden) {
    pointer = new ScenePointer(canvas.value, motion)
    frameId = requestAnimationFrame(tick)
  }
}

watch([canvas, () => props.file], async ([element, file], _, onCleanup) => {
  if (!element)
    return
  const controller = new AbortController()
  const { signal } = controller
  onCleanup(() => {
    controller.abort()
    release()
  })
  state.value = 'loading'
  try {
    const instance = await K2DStagePlayer.fromFile(element, file, {
      signal,
      onDeviceLost: () => {
        if (!signal.aborted)
          fail(new Error('K2D_DEVICE_LOST'))
      },
    })
    if (signal.aborted) {
      instance.dispose()
      return
    }
    player = instance
    player.configure(props.settings ?? {})
    instance.draw()
    state.value = 'mounted'
    emit('ready', instance)
    syncLoop()
  }
  catch (error) {
    if (!signal.aborted)
      fail(error)
  }
}, { flush: 'post' })

watch(() => props.settings, settings => player?.configure(settings ?? {}), { deep: true })
watch(() => props.cursorPosition, (point) => {
  if (pointer && point && Number.isFinite(point.x) && Number.isFinite(point.y))
    motion.cursor = { x: point.x, y: point.y }
  else
    motion.cursor = undefined
})
watch(() => props.paused, syncLoop)
onMounted(() => document.addEventListener('visibilitychange', syncLoop))
onBeforeUnmount(() => document.removeEventListener('visibilitychange', syncLoop))

defineExpose({
  setEmotion: (name: K2DEmotion, intensity?: number, durationMs?: number) => player?.setEmotion(name, intensity, durationMs),
  canvasElement: () => canvas.value,
  captureFrame: () => player?.captureFrame() ?? Promise.resolve(null),
})
</script>

<template>
  <canvas ref="canvas" :data-state="state" :style="{ opacity: values.opacity }" />
</template>
