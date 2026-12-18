<script setup lang="ts">
/**
 * The megaphone watermark of the announcements: large, faint, tilted up, and cut by the corner that it stands in.
 *
 * Use when:
 * - A surface of the announcements needs its mark: the web dialog at its start corner, and the reading card of the
 *   desktop window at its end corner. The surface is `relative` and clips the mark.
 */
const props = withDefaults(defineProps<{
  /** The bottom corner that the mark stands in. At the end corner it turns over, so it still speaks toward the content. */
  side?: 'start' | 'end'
  /** Slides in from its edge when it mounts, for a window that opens with the mark. */
  enter?: boolean
}>(), { side: 'start', enter: false })
</script>

<template>
  <div
    v-motion
    aria-hidden="true"
    :class="[
      'pointer-events-none absolute -bottom-8 z-0 size-40',
      props.side === 'end' ? '-right-4' : '-left-4',
      'text-neutral-900/[0.045] dark:text-white/[0.04]',
    ]"
    :initial="props.enter ? { scale: 0.9, opacity: 0, x: props.side === 'end' ? 20 : -20 } : undefined"
    :enter="props.enter ? { scale: 1, opacity: 1, x: 0 } : undefined"
    :duration="500"
  >
    <div :class="['i-mingcute:announcement-line size-40', props.side === 'end' ? '-scale-x-100 rotate-12' : '-rotate-12']" />
  </div>
</template>
