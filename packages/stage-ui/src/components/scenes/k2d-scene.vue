<script setup lang="ts">
import type { K2DEmotion, K2DFrameProbe, K2DSpeechSource, K2DStagePlayer } from '@proj-airi/stage-ui-k2d'

import type { AvatarTouch } from '../../libs/avatar-touch/notify'

import { coverRect } from '@proj-airi/stage-shared'
import { storeToRefs } from 'pinia'
import { defineAsyncComponent, onErrorCaptured, onScopeDispose, useTemplateRef, watch } from 'vue'

import { useK2DErrorMessage } from '../../composables/k2d-import'
import { useSettingsK2D } from '../../stores/settings/k2d'
import { useSettingsStageModel } from '../../stores/settings/stage-model'

defineProps<{
  backgroundUrl?: string | null
  draft?: File
  paused?: boolean
  frameProbe?: K2DFrameProbe
  speech?: K2DSpeechSource
  cursorPosition?: { x: number, y: number }
}>()
const emit = defineEmits<{ error: [error: Error], touch: [event: AvatarTouch], ready: [snapshot: K2DStagePlayer['snapshot']] }>()
const state = defineModel<'pending' | 'loading' | 'mounted'>('state', { required: true })
const { stageModelSelectedDisplayModel: model, stageModelSelectedUrl } = storeToRefs(useSettingsStageModel())
const { current } = storeToRefs(useSettingsK2D())
const message = useK2DErrorMessage()
const K2D = defineAsyncComponent(() => import('@proj-airi/stage-ui-k2d').then(module => module.K2D))
const scene = useTemplateRef('scene')
const background = useTemplateRef('background')

let pending: (() => void) | undefined
let cancel: AbortController | undefined

function clearCue() {
  pending = undefined
  cancel?.abort()
  cancel = undefined
}

// Only the newest cue owns the expression, even while the async renderer loads.
function setEmotion(name: K2DEmotion, intensity = 1, durationMs?: number, signal?: AbortSignal) {
  if (signal?.aborted)
    return
  clearCue()
  if (signal) {
    cancel = new AbortController()
    signal.addEventListener('abort', () => setEmotion('neutral'), { once: true, signal: cancel.signal })
  }
  const apply = () => scene.value?.setEmotion(name, intensity, durationMs)
  if (scene.value && state.value === 'mounted')
    apply()
  else
    pending = apply
}

function onReady(player: K2DStagePlayer) {
  emit('ready', player.snapshot)
  pending?.()
  pending = undefined
}

watch(stageModelSelectedUrl, clearCue, { flush: 'sync' })
onScopeDispose(clearCue)

function touch(zone: 'pat' | 'cheek' | 'shoulder') {
  emit('touch', {
    region: zone === 'shoulder' ? 'body' : 'head',
    gesture: zone === 'pat' ? 'pat' : 'tap',
  })
}

function report(error: unknown) {
  emit('error', new Error(message(error)))
}

onErrorCaptured((error) => {
  report(error)
  return false
})

async function captureFrame() {
  const image = background.value
  const frame = await scene.value?.captureFrame()
  if (!frame || !image?.naturalWidth || image !== background.value)
    return frame ?? undefined

  const character = await createImageBitmap(frame)
  try {
    const output = new OffscreenCanvas(character.width, character.height)
    const context = output.getContext('2d')
    if (!context)
      return frame
    const rect = coverRect(output, { width: image.naturalWidth, height: image.naturalHeight })
    context.drawImage(image, rect.x, rect.y, rect.width, rect.height)
    context.drawImage(character, 0, 0)
    return await output.convertToBlob()
  }
  finally {
    character.close()
  }
}

defineExpose({
  setEmotion,
  canvasElement: () => scene.value?.canvasElement() ?? undefined,
  captureFrame,
})
</script>

<template>
  <div v-if="model?.type === 'file'" :class="['relative h-full w-full']">
    <img v-if="backgroundUrl" :key="backgroundUrl" ref="background" :src="backgroundUrl" alt="" :class="['pointer-events-none absolute inset-0 h-full w-full object-cover']">
    <K2D
      :key="stageModelSelectedUrl"
      ref="scene"
      v-model:state="state"
      :file="draft ?? model.file"
      :paused="paused"
      :frame-probe="frameProbe"
      :speech="speech"
      :cursor-position="cursorPosition"
      :settings="current"
      :class="['relative block h-full w-full']"
      @touch="touch"
      @error="report"
      @ready="onReady"
    />
  </div>
</template>
