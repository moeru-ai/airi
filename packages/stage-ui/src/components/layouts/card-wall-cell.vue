<script setup lang="ts">
/**
 * Draws one card of a `CardWall`. The card renders here, so a change that it reads draws only this card again. A change
 * of the wall, such as a height that moves, draws no card again.
 */
const props = defineProps<{ item: string }>()

defineSlots<{ default: (props: { item: string }) => unknown }>()
</script>

<template>
  <slot :item="props.item" />
</template>
