<script setup lang="ts">
import type { CommandMenuRow } from '../composables/use-command-menu'

import { AnimatedContent, menuItemClasses } from '@proj-airi/ui'
import { useActiveElement } from '@vueuse/core'
import { PopoverAnchor, PopoverContent, PopoverPortal, PopoverRoot } from 'reka-ui'
import { computed, ref, shallowRef, useId, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { SCROLL_EDGE_FADE_LENGTH, useScrollEdgeFade } from '../../../../composables/use-scroll-edge-fade'
import { RECIPE_ICONS } from '../../../../tools/icons'

/**
 * The popover of the `/` menu above a chat composer, as `ChatCommandMenu` drives it. The slot is the composer field,
 * which keeps the focus: the menu is a list that the keys of the field move through, and a press on a row picks it
 * without taking the focus. It opens above the field, with the surface and the motion of the other composer menus.
 */
const props = defineProps<{
  open: boolean
  items: readonly CommandMenuRow[]
  /** The row that Enter picks. */
  active: number
  /** The id of the list. Each row gets `${listId}-${index}`, which the field names as its active row. */
  listId?: string
}>()

const emit = defineEmits<{
  pick: [index: number]
  hover: [index: number]
}>()

defineSlots<{
  /** The composer field that the menu opens above. */
  default: () => unknown
}>()

/** The rows that the menu shows at once. A longer list scrolls. */
const VISIBLE_ROWS = 8

const { t } = useI18n()
const ownId = useId()
const listId = computed(() => props.listId ?? ownId)
const list = useTemplateRef<HTMLElement>('list')
const anchor = useTemplateRef<{ $el?: Element }>('anchor')
const activeElement = useActiveElement()
/**
 * Whether the composer field has the focus. The menu floats above the page, so it shows only then: a view that covers
 * the field, such as the list of conversations, takes the focus, and the menu goes with it.
 */
const fieldFocused = computed(() => {
  const field = anchor.value?.$el
  return field instanceof Element && activeElement.value instanceof Element && field.contains(activeElement.value)
})
/**
 * The rows and the active row that the menu shows. The list of the composer empties when the menu closes, so a closing
 * menu keeps its last rows through its exit motion and leaves at its height, with no empty frame.
 */
const shown = shallowRef({ items: props.items, active: props.active })
watch(() => [props.open, props.items, props.active] as const, ([open, items, active]) => {
  if (open && items.length > 0)
    shown.value = { items, active }
})
/** Whether the pointer moved the active row. The row under the pointer is in view already, so it scrolls nothing. */
let movedByPointer = false
/** The height of the first `VISIBLE_ROWS` rows in pixels, measured from the rows, or `undefined` while the list is shorter. */
const rowsHeight = ref<number>()

// Measure after each render and before the paint, so the menu never shows a frame at its full length. The list mounts
// again on each open, so its mount measures too. A closed menu has no list and keeps the last height.
watch([() => shown.value.items, list], () => {
  const rows = list.value?.children
  if (!rows)
    return
  if (rows.length <= VISIBLE_ROWS) {
    rowsHeight.value = undefined
    return
  }
  const first = rows[0] as HTMLElement
  const last = rows[VISIBLE_ROWS - 1] as HTMLElement
  rowsHeight.value = last.offsetTop + last.offsetHeight - first.offsetTop
}, { flush: 'post' })

// Arrow keys move the active row, so keep it in view, also when it goes back to the row under the pointer. The list
// mounts again on each open at its top, while the active row can be one further down that the owner chose before, so a
// new list and its new height scroll to it too.
watch([() => shown.value.active, list, rowsHeight], () => {
  if (!movedByPointer)
    list.value?.children[shown.value.active]?.scrollIntoView({ block: 'nearest' })
  movedByPointer = false
}, { flush: 'post' })

// The rows fade out at each edge where more rows go on.
const fadeStyle = useScrollEdgeFade(list)

// A row of a closing menu is gone from the list of the composer, so it takes no pointer.
function hover(index: number) {
  if (!props.open || index === props.active)
    return
  movedByPointer = true
  emit('hover', index)
}

defineExpose({
  /** Gives the focus back to the composer field, where the menu shows. */
  focusField() {
    const field = anchor.value?.$el
    const input = field instanceof HTMLElement && field.matches('textarea, input') ? field : field instanceof Element ? field.querySelector('textarea, input') : null
    if (input instanceof HTMLElement)
      input.focus()
  },
})
</script>

<template>
  <PopoverRoot :open="props.open && fieldFocused">
    <PopoverAnchor ref="anchor" as-child>
      <slot />
    </PopoverAnchor>
    <PopoverPortal>
      <!-- The field keeps the focus, and the draft decides when the menu closes, so the popover takes no focus and ignores outside presses. -->
      <PopoverContent
        as-child
        side="top"
        align="start"
        :side-offset="6"
        :collision-padding="8"
        :class="[
          'z-[10000] w-[min(22rem,calc(100vw-1rem))] rounded-xl border p-1 shadow-lg outline-none backdrop-blur-md',
          'border-neutral-100/80 bg-neutral-100/80 text-neutral-700',
          'dark:border-neutral-800/60 dark:bg-neutral-800/80 dark:text-neutral-100',
        ]"
        @open-auto-focus.prevent
        @close-auto-focus.prevent
        @interact-outside.prevent
        @escape-key-down.prevent
      >
        <AnimatedContent>
          <!-- The list scrolls past `VISIBLE_ROWS`, and never grows past the room above the field. The 0.5rem is the padding of the popover. -->
          <div
            :id="listId"
            ref="list"
            role="listbox"
            :aria-label="t('stage.chat.command-menu.label')"
            :class="[
              'flex flex-col overflow-y-auto',
              'mask-[linear-gradient(to_bottom,transparent,black_var(--fade-top),black_calc(100%_-_var(--fade-bottom)),transparent)]',
            ]"
            :style="{
              maxHeight: 'calc(var(--reka-popover-content-available-height) - 0.5rem)',
              height: rowsHeight === undefined ? undefined : `${rowsHeight}px`,
              // An arrow key scrolls the active row clear of the fade.
              scrollPaddingBlock: `${SCROLL_EDGE_FADE_LENGTH}px`,
              ...fadeStyle,
            }"
          >
            <div
              v-for="(row, index) in shown.items"
              :id="`${listId}-${index}`"
              :key="`${row.recipe.id}:${row.word}`"
              role="option"
              :aria-selected="index === shown.active"
              :data-highlighted="index === shown.active ? '' : undefined"
              :class="menuItemClasses"
              @pointerdown.prevent
              @pointermove="hover(index)"
              @click="props.open && emit('pick', index)"
            >
              <span :class="[RECIPE_ICONS[row.recipe.decision ? 'decision' : 'instructions'], 'size-4.5 shrink-0', 'text-primary-500 dark:text-primary-400']" aria-hidden="true" />
              <span :class="['min-w-0 flex flex-col', 'gap-1']">
                <span :class="['truncate font-medium']">/{{ row.word }}</span>
                <span :class="['truncate', 'text-xs', 'text-neutral-500 dark:text-neutral-400']">{{ row.recipe.name }}</span>
              </span>
            </div>
          </div>
        </AnimatedContent>
      </PopoverContent>
    </PopoverPortal>
  </PopoverRoot>
</template>
