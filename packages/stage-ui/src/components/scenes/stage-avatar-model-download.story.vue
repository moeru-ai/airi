<script setup lang="ts">
import { onScopeDispose, ref } from 'vue'

import StageAvatarModelDownload from './stage-avatar-model-download.vue'

// A download that receives its bytes in uneven chunks, so the ring shows how it eases between them.
const progress = ref<number>()
let timer: ReturnType<typeof setInterval> | undefined
function play() {
  clearInterval(timer)
  progress.value = undefined
  let step = 0
  timer = setInterval(() => {
    step += 1
    if (step < 3)
      return
    progress.value = Math.min(100, (progress.value ?? 0) + Math.round(Math.random() * 18))
    if (progress.value >= 100)
      clearInterval(timer)
  }, 500)
}
play()
onScopeDispose(() => clearInterval(timer))
</script>

<template>
  <Story title="Stage Avatar Model Download" group="scenes">
    <Variant id="waiting" title="Before the first bytes">
      <div :class="['relative h-80 w-full bg-neutral-200 dark:bg-neutral-800']">
        <StageAvatarModelDownload name="Airi" />
      </div>
    </Variant>
    <Variant id="progress" title="42 percent">
      <div :class="['relative h-80 w-full bg-neutral-200 dark:bg-neutral-800']">
        <StageAvatarModelDownload name="Airi" :progress="42" />
      </div>
    </Variant>
    <Variant id="live" title="A live download">
      <div :class="['relative h-80 w-full bg-neutral-200 dark:bg-neutral-800']">
        <StageAvatarModelDownload name="Airi" :progress="progress" />
        <button :class="['absolute bottom-2 right-2 rounded-lg bg-white px-3 py-1 text-sm dark:bg-neutral-900']" @click="play">
          Replay
        </button>
      </div>
    </Variant>
  </Story>
</template>
