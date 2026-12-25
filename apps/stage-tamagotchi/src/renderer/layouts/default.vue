<script setup lang="ts">
import { RouterView } from 'vue-router'
</script>

<template>
  <div
    :class="[
      'h-full w-full',
      'flex flex-col gap-4',
    ]"
  >
    <RouterView />
  </div>
</template>
