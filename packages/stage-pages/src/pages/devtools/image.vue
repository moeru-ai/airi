<script setup lang="ts">
import { useClipboard } from '@vueuse/core'
import { ref } from 'vue'

const image = ref<File>()
const imageDataURL = ref<string>('')
const { copy } = useClipboard({ source: imageDataURL })

async function readAsDataURL(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()

    reader.onload = (e) => {
      resolve(e.target?.result?.toString() || '')
    }
    reader.onerror = (e) => {
      reject(e)
    }

    reader.readAsDataURL(file)
  })
}

async function handleFileChange(event: Event) {
  const target = event.target as HTMLInputElement
  const file = target.files?.[0]
  if (file) {
    image.value = file

    const dataURL = await readAsDataURL(file)
    imageDataURL.value = dataURL
  }
}
</script>

<template>
  <div>
    <label
      :class="[
        'flex flex-col items-center justify-center',
        'rounded-lg',
        'bg-neutral-100',
        'px-4 py-3',
      ]"
    >
      <input type="file" accept="image/*" hidden @change="handleFileChange">
      <span>Upload Image</span>
    </label>
    <div v-if="imageDataURL">
      <img :src="imageDataURL" alt="Uploaded Image" class="w-100">
      <pre
        :class="[
          'text-wrap-any text-wrap text-black font-mono',
          'max-h-100',
          'overflow-scroll',
          'rounded-lg',
          'bg-neutral-100',
        ]"
      >
        {{ imageDataURL }}
      </pre>
      <button
        :class="[
          'mt-4 px-4 py-2',
          'rounded-lg',
          'bg-primary-500',
          'text-white',
        ]"
        @click="() => copy()"
      >
        Copy Data URL
      </button>
    </div>
  </div>
</template>

<style lang="css" scoped>
.text-wrap-any {
  word-break: break-word;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
</style>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.system.sections.section.developer.sections.section.image.title
  subtitleKey: tamagotchi.settings.devtools.title
</route>
