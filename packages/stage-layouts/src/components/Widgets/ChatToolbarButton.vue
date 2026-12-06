<script setup lang="ts">
import { Button } from '@proj-airi/ui'

defineOptions({ inheritAttrs: false })

withDefaults(defineProps<{
  active?: boolean
}>(), {
  active: false,
})
</script>

<template>
  <Button
    v-bind="$attrs"
    size="unset"
    shape="rect"
    variant="secondary"
    :color="active ? 'primary' : 'neutral'"
    :class="[
      'size-9 shrink-0 rounded-xl text-lg backdrop-blur-md',
      active
        ? 'bg-primary-100/85 text-primary-600 dark:bg-primary-900/50 dark:text-primary-300'
        : 'bg-neutral-50/75 text-neutral-600 hover:bg-neutral-100/90 hover:text-primary-600 dark:bg-neutral-800/75 dark:text-neutral-300 dark:hover:bg-neutral-800 dark:hover:text-primary-300',
    ]"
  >
    <slot />
  </Button>
</template>
