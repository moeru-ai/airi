<script setup lang="ts">
import { shallowRef } from 'vue'

import ChatComposerImages from './composer-images.vue'

function pictureOf(name: string, color: string) {
  return new File([`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80"><rect width="80" height="80" fill="${color}"/></svg>`], `${name}.svg`, { type: 'image/svg+xml' })
}

const picks = [
  { id: 'first', file: pictureOf('first', '#f59e0b') },
  { id: 'second', file: pictureOf('second', '#0ea5e9') },
  { id: 'third', file: pictureOf('third', '#10b981') },
]
const reading = shallowRef<{ id: string, file?: File }[]>([{ id: 'first' }, ...picks.slice(1)])
const ready = shallowRef<{ id: string, file?: File }[]>(picks)

function finishReading() {
  reading.value = reading.value.map(image => picks.find(pick => pick.id === image.id) ?? image)
}
</script>

<template>
  <Story title="Chat Composer Images" group="chat" :layout="{ type: 'grid', width: 420 }">
    <template #controls>
      <ThemeColorsHueControl />
      <HstButton @click="finishReading">
        Finish the first image
      </HstButton>
    </template>

    <Variant id="reading" title="The first image is still being read">
      <ChatComposerImages :images="reading" @remove="id => reading = reading.filter(image => image.id !== id)" />
    </Variant>

    <Variant id="ready" title="Every image is ready">
      <ChatComposerImages :images="ready" @remove="id => ready = ready.filter(image => image.id !== id)" />
    </Variant>
  </Story>
</template>
