<script setup lang="ts">
import { computed, ref } from 'vue'

/** A field for code with the numbers of its lines. It is as high as its code, within the height that the caller
 * allows, and the caller gives its fill. */
defineProps<{ label: string }>()

const code = defineModel<string>({ required: true })

const lines = computed(() => Array.from({ length: code.value.split('\n').length }, (_, index) => index + 1).join('\n'))
const gutter = ref<HTMLElement>()

function syncGutter(event: Event) {
  if (gutter.value)
    gutter.value.scrollTop = (event.target as HTMLTextAreaElement).scrollTop
}
</script>

<template>
  <!-- The lines do not wrap, so the numbers in the gutter stay beside their lines. The gutter follows the scroll. -->
  <div :class="['grid grid-cols-[auto_minmax(0,1fr)] grid-rows-[minmax(0,1fr)]', 'overflow-hidden', 'font-mono text-xs leading-relaxed', 'focus-within:ring-2 focus-within:ring-primary-300/60']">
    <pre ref="gutter" :class="['m-0', 'overflow-hidden', 'select-none', 'py-2.5 pl-3 pr-2', 'text-right', 'text-neutral-400 dark:text-neutral-500']" aria-hidden="true">{{ lines }}</pre>
    <textarea
      v-model="code"
      spellcheck="false"
      wrap="off"
      :aria-label="label"
      :class="['resize-none', 'border-none bg-transparent outline-none', 'py-2.5 px-3', 'whitespace-pre', 'text-neutral-800 dark:text-neutral-100']"
      @scroll="syncGutter"
    />
  </div>
</template>
