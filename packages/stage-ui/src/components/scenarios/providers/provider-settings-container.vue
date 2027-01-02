<script setup lang="ts">
defineProps<{
  disabled?: boolean
}>()
</script>

<template>
  <fieldset
    :disabled="disabled"
    :class="[
      'm-0 min-w-0 border-0',
      'flex flex-col gap-6',
      'rounded-xl',
      'bg-neutral-50',
      'p-4',
      'dark:bg-[rgba(0,0,0,0.3)]',
    ]"
  >
    <slot />
  </fieldset>
</template>
