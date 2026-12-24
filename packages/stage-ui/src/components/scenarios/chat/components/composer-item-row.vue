<script setup lang="ts" generic="Item">
import type { ComponentPublicInstance } from 'vue'

import { TransitionVertical } from '@proj-airi/ui'
import { useTemplateRef } from 'vue'

import { LIST_ITEM_TRANSITION, useListReorderMotion } from '../../../../composables/use-list-reorder-motion'

/**
 * A row of items above the text of a composer, such as the images that wait to be sent.
 *
 * The first item opens the row, and the last one closes it: one edge moves, and the row fades with it. In an open row, a
 * new item fades in at its place. A removed item fades where it was, and the items after it slide into its place.
 */
defineOptions({ inheritAttrs: false })

const props = defineProps<{
  items: readonly Item[]
  /** The key of an item. It stays while the item is in the row. */
  itemKey: (item: Item) => string
}>()

defineSlots<{
  default: (props: { item: Item, index: number }) => unknown
}>()

const row = useTemplateRef<ComponentPublicInstance>('row')
const { holdLeavingItem } = useListReorderMotion({
  list: () => row.value?.$el,
  keys: () => props.items.map(props.itemKey),
  keyOf: item => item.dataset.itemKey,
  axis: 'x',
})
</script>

<template>
  <TransitionVertical>
    <TransitionGroup
      v-if="props.items.length"
      v-bind="{ ...LIST_ITEM_TRANSITION, ...$attrs }"
      ref="row"
      tag="div"
      :class="['relative flex gap-2 overflow-x-auto scrollbar-none']"
      @before-leave="holdLeavingItem"
    >
      <div v-for="(item, index) in props.items" :key="props.itemKey(item)" :data-item-key="props.itemKey(item)" :class="['shrink-0']">
        <slot :item="item" :index="index" />
      </div>
    </TransitionGroup>
  </TransitionVertical>
</template>
