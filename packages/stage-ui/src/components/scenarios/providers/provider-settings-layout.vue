<script setup lang="ts">
defineProps<{
  providerName?: string
  providerIcon?: string
  providerIconColor?: string
  onBack?: () => void
}>()
</script>

<template>
  <slot />
  <div
    v-motion
    :class="[
      'pointer-events-none',
      'fixed bottom-0 right--5 top-[calc(100dvh-15rem)] z--1',
      'size-60',
      'text-neutral-200/50',
      'dark:text-neutral-600/20',
    ]"
    :initial="{ scale: 0.9, opacity: 0, x: 20 }"
    :enter="{ scale: 1, opacity: 1, x: 0 }"
    :duration="500"
  >
    <div
      :class="[
        'text-60',
        providerIcon || providerIconColor,
      ]"
    />
  </div>
</template>
