<script setup lang="ts">
// No props needed for this container component
</script>

<template>
  <div
    :class="[
      'flex flex-col gap-6',
      'rounded-xl',
      'bg-neutral-50',
      'p-4',
      'dark:bg-[rgba(0,0,0,0.3)]',
    ]"
  >
    <slot />
  </div>
</template>
