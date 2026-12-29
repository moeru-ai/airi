<script setup lang="ts">
import { InputFileCard } from '@proj-airi/ui'
import { Vibrant } from 'node-vibrant/browser'
import { ref, watch } from 'vue'

const files = ref<File[]>([])
const image = ref<HTMLImageElement>()
const colors = ref<string[]>([])
const colorsDebug = ref<string[]>([])

function handleFileChange(file: File) {
  const img = new Image()
  img.src = URL.createObjectURL(file)
  img.onload = handleImageLoad
  image.value = img
}

async function handleImageLoad() {
  if (!image.value)
    return

  const vibrant = new Vibrant(image.value)
  const palette = await vibrant.getPalette()
  colors.value = Object.values(palette).map(color => color?.hex).filter(it => typeof it === 'string')
  colorsDebug.value = Object.values(palette).map(color => JSON.stringify(color))
}

watch(files, (files) => {
  handleFileChange(files[0])
}, { deep: true })
</script>

<template>
  <div class="flex flex-col gap-4">
    <div
      :class="[
        'w-full',
        'flex gap-2',
        'border-2 border-neutral-200 rounded-lg border-solid',
        'bg-neutral-50',
        'p-4',
        'dark:border-neutral-800 dark:bg-neutral-900',
      ]"
    >
      <div v-for="(color, index) in colors" :key="index" :style="{ backgroundColor: color }" class="size-20 rounded-full" />
    </div>
    <div
      :class="[
        'w-full',
        'flex gap-2',
        'border-2 border-neutral-200 rounded-lg border-solid',
        'bg-neutral-50',
        'p-4',
        'dark:border-neutral-800 dark:bg-neutral-900',
      ]"
    >
      {{ colorsDebug }}
    </div>
    <div class="flex gap-2">
      <InputFileCard v-model="files" class="h-60 w-full" />
    </div>
    <div
      :class="[
        'h-60',
        'border-2 border-neutral-200 rounded-lg border-solid',
        'bg-neutral-50',
        'dark:border-neutral-800 dark:bg-neutral-900',
      ]"
    >
      <img v-if="image" :src="image.src" class="h-full w-full object-contain">
    </div>
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.system.sections.section.developer.sections.section.vibrant.title
  subtitleKey: tamagotchi.settings.devtools.title
</route>
