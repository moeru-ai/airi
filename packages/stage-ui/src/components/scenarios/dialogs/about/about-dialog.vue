<script setup lang="ts">
import { ResponsiveDialog } from '@proj-airi/ui'

const showDialog = defineModel({ type: Boolean, default: false, required: false })
</script>

<template>
  <ResponsiveDialog
    v-model="showDialog"
    title="About"
    size="2xl"
    content-class="md:overflow-y-auto scrollbar-none"
  >
    <template v-if="$slots.trigger" #trigger>
      <slot name="trigger" />
    </template>
    <slot />
  </ResponsiveDialog>
</template>
