<script setup lang="ts">
defineProps<{
  to: string
  label?: string
}>()
</script>

<template>
  <a class="cursor-pointer">
    <slot />
  </a>
</template>
