<script setup lang="ts">
import { ListItemButton } from '@proj-airi/ui'

/**
 * One answer row of the questions of a reply. A list row has no fill at rest, and the bubble behind it is tinted, so
 * each row gets a surface of its own, 8px round as the row.
 *
 * A row that takes a tap is a `ListItemButton`. A read-only row, for example a sent answer or an option of locked
 * questions, is text with the same look, so a screen reader does not announce a button that does nothing.
 */
const props = withDefaults(defineProps<{
  title: string
  description?: string
  selected?: boolean
  readonly?: boolean
  /** Draws the row faint, for an option that the owner did not pick once the questions lock. */
  faint?: boolean
}>(), {
  description: undefined,
  selected: false,
  readonly: false,
  faint: false,
})

const emit = defineEmits<{
  select: []
}>()
</script>

<template>
  <div :class="['rounded-lg', 'bg-white/75 dark:bg-neutral-900/50', props.faint ? 'opacity-50' : '']">
    <ListItemButton v-if="!props.readonly" :title="props.title" :description="props.description" :selected="props.selected" @click="emit('select')">
      <template v-if="$slots.trailing" #trailing>
        <slot name="trailing" />
      </template>
    </ListItemButton>
    <!-- The look of a `ListItemButton`, which is always a button. -->
    <div
      v-else
      :aria-current="props.selected ? 'true' : undefined"
      :class="[
        'relative w-full overflow-hidden rounded-lg px-3 py-2',
        props.selected
          ? 'bg-white text-neutral-900 shadow-sm dark:bg-neutral-700/70 dark:text-neutral-50'
          : 'text-neutral-600 dark:text-neutral-300',
      ]"
    >
      <span v-if="props.selected" aria-hidden="true" :class="['absolute inset-y-2 left-1 w-1 rounded-full bg-primary-500 dark:bg-primary-400']" />
      <span :class="['block pl-2']">
        <span :class="['flex items-start justify-between gap-2']">
          <span :class="['line-clamp-2 text-sm font-medium leading-snug']">{{ props.title }}</span>
          <span v-if="$slots.trailing" :class="['mt-1.5 flex shrink-0 items-center']">
            <slot name="trailing" />
          </span>
        </span>
        <span
          v-if="props.description"
          :class="['mt-1 block text-xs tabular-nums', props.selected ? 'text-neutral-500 dark:text-neutral-300' : 'text-neutral-400 dark:text-neutral-500']"
        >
          {{ props.description }}
        </span>
      </span>
    </div>
  </div>
</template>
