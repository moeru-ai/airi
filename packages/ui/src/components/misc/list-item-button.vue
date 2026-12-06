<script setup lang="ts">
/**
 * A selectable list row: a title of up to two lines, an optional secondary line, and a trailing mark.
 *
 * Use when:
 * - A side list picks what a pane shows, for example announcements, conversations, or documents.
 * - A row needs more than one line, which a `GhostButton` cannot hold: it keeps its label on one centered line.
 *
 * The row is a plain `<button>` and forwards its attributes, so a Reka trigger can wrap it with `as-child`
 * (for example `<TabsTrigger as-child>`). The caller states the selection with `selected`.
 */
const props = withDefaults(defineProps<{
  /** The main text. It wraps to at most two lines. */
  title: string
  /** A short secondary line under the title, for example a date. The `description` slot replaces it. */
  description?: string
  /** Shows the selected surface and the accent bar. @default false */
  selected?: boolean
}>(), {
  description: undefined,
  selected: false,
})
</script>

<template>
  <button
    type="button"
    :data-selected="props.selected ? '' : undefined"
    :class="[
      'group relative w-full overflow-hidden rounded-xl px-3.5 py-2.5 text-left outline-none transition-colors duration-150',
      'focus-visible:outline-2 focus-visible:outline-primary-500',
      props.selected
        ? 'bg-white/95 text-neutral-900 shadow-sm dark:bg-primary-500/20 dark:text-neutral-50'
        : 'text-neutral-600 hover:bg-neutral-900/5 hover:text-neutral-900 dark:text-neutral-300 dark:hover:bg-white/6 dark:hover:text-neutral-50',
    ]"
  >
    <!-- Decoration under the text, for example a faded cover. It takes no pointer and no space. -->
    <span v-if="$slots.background" aria-hidden="true" :class="['pointer-events-none absolute inset-0']">
      <slot name="background" />
    </span>
    <span
      v-if="props.selected"
      aria-hidden="true"
      :class="['absolute inset-y-2.5 left-1.5 z-2 w-1 rounded-full bg-primary-500 dark:bg-primary-400']"
    />
    <span :class="['relative z-1 block pl-2']">
      <span :class="['flex items-start justify-between gap-2']">
        <span :class="['line-clamp-2 text-sm font-medium leading-snug']">{{ props.title }}</span>
        <span v-if="$slots.trailing" :class="['mt-1.5 flex shrink-0 items-center']">
          <slot name="trailing" />
        </span>
      </span>
      <span
        v-if="props.description || $slots.description"
        :class="[
          'mt-1 block text-xs tabular-nums',
          props.selected ? 'text-neutral-500 dark:text-primary-200/80' : 'text-neutral-400 dark:text-neutral-500',
        ]"
      >
        <slot name="description">{{ props.description }}</slot>
      </span>
    </span>
  </button>
</template>
