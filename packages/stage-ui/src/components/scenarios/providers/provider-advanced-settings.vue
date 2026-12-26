<script setup lang="ts">
import { Collapsible } from '@proj-airi/ui'
import { ref } from 'vue'

const props = defineProps<{
  title?: string
  initialVisible?: boolean
}>()

const visible = ref(props.initialVisible || false)

function toggleVisible() {
  visible.value = !visible.value
}
</script>

<template>
  <Collapsible class="w-full">
    <template #trigger="slotProps">
      <button
        :aria-expanded="slotProps.visible"
        :class="[
          'w-full',
          'flex items-center gap-1.5',
          'outline-none',
          'transition-all duration-250 ease-in-out',
          '[&_.provider-icon]:grayscale-100 [&_.provider-icon]:hover:grayscale-0',
        ]"
        @click="() => slotProps.setVisible(!slotProps.visible) && toggleVisible()"
      >
        <h2
          :class="[
            'text-lg text-neutral-500',
            'md:text-2xl',
            'dark:text-neutral-400',
          ]"
        >
          <span>{{ title || 'Advanced' }}</span>
        </h2>
        <div
          :class="[
            'transform transition-transform duration-250',
            { 'rotate-180': slotProps.visible },
          ]"
        >
          <div class="i-solar:alt-arrow-down-linear" />
        </div>
      </button>
    </template>
    <div class="mt-4 space-y-2">
      <slot />
    </div>
  </Collapsible>
</template>
