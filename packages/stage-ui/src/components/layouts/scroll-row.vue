<script setup lang="ts">
import { useEventListener, useMutationObserver, usePreferredReducedMotion } from '@vueuse/core'
import { onMounted, useTemplateRef } from 'vue'

import { SCROLL_EDGE_FADE_LENGTH, useScrollEdgeFade } from '../../composables/use-scroll-edge-fade'
import { scrollRowTo } from '../../utils/scroll-row-to'

/**
 * A row of cards that scrolls sideways when the cards do not fit, for example the providers of a module. An edge that
 * cuts a card off fades, so the owner sees that the row goes on.
 *
 * A row of radio cards sets `as="fieldset"` and the role of the group. The row starts at its selected card, also when the
 * cards come later, and slides to a card that the owner selects.
 */
const props = withDefaults(defineProps<{
  /** @default 'div' */
  as?: 'div' | 'fieldset'
}>(), { as: 'div' })

const row = useTemplateRef<HTMLElement>('row')
const fadeStyle = useScrollEdgeFade(row, 'x')
const reducedMotion = usePreferredReducedMotion()

function showSelected(behavior: ScrollBehavior) {
  const selected = row.value?.querySelector('input[type="radio"]:checked')?.closest('label')
  if (row.value && selected)
    scrollRowTo(row.value, selected, behavior, SCROLL_EDGE_FADE_LENGTH)
}
onMounted(() => showSelected('instant'))
useMutationObserver(row, () => showSelected('instant'), { childList: true })
useEventListener(row, 'change', () => showSelected(reducedMotion.value === 'reduce' ? 'instant' : 'smooth'))
</script>

<template>
  <!-- The browser gives a fieldset the least width of its content, so the row takes 0 to scroll inside its place. -->
  <component
    :is="props.as"
    ref="row"
    :style="fadeStyle"
    :class="[
      'min-w-0 flex flex-row gap-4 overflow-x-auto scroll-smooth scrollbar-none',
      'mask-[linear-gradient(to_right,transparent,black_var(--fade-start),black_calc(100%_-_var(--fade-end)),transparent)]',
    ]"
  >
    <slot />
  </component>
</template>
