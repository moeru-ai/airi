<script setup lang="ts">
import { useSlots } from 'vue'

import BasicInputFile from './basic-input-file.vue'

defineProps<{
  accept?: string
  multiple?: boolean
}>()

const slots = useSlots()
</script>

<template>
  <BasicInputFile
    :class="[
      'min-h-[120px] flex flex-col cursor-pointer items-center justify-center rounded-xl p-6',
      'border-dashed border-2',
      'transition-all duration-300',
      'opacity-95',
      'hover:scale-100 hover:opacity-100 hover:shadow-md hover:dark:shadow-lg',
    ]"
    :is-not-dragging-classes="[
      'border-neutral-200 dark:border-neutral-700 hover:border-primary-300 dark:hover:border-primary-700',
      'bg-white/60 dark:bg-black/30 hover:bg-white/80 dark:hover:bg-black/40',
    ]"
    :is-dragging-classes="[
      'border-primary-400 dark:border-primary-600 hover:border-primary-300 dark:hover:border-primary-700',
      'bg-primary-50/5 dark:bg-primary-900/5',
    ]"
    :accept="accept"
    :multiple="multiple"
  >
    <template #default="{ isDragging }">
      <slot v-if="slots.default" :is-dragging="isDragging" />
      <div
        v-else
        :class="[
          'flex flex-col items-center',
          isDragging ? 'text-primary-500 dark:text-primary-400' : 'text-neutral-400 dark:text-neutral-500',
        ]"
      >
        <div class="i-solar:upload-square-line-duotone mb-2 text-5xl" />
        <p class="text-center text-lg font-medium">
          Upload
        </p>
        <p v-if="isDragging" class="text-center text-sm">
          Release to upload
        </p>
        <p v-else class="text-center text-sm">
          Click or drag and drop a file here
        </p>
      </div>
    </template>
  </BasicInputFile>
</template>
