<script setup lang="ts">
/**
 * The megaphone watermark of the reading card in the announcements window of the desktop app. It is the watermark of
 * the web dialog, mirrored to the end corner, and it comes in from that edge when the window opens.
 *
 * Use when:
 * - A reading card of `AnnouncementBoard` stands in a window (`surface="window"`). The card is `relative` and clips it.
 */
</script>

<template>
  <div
    v-motion
    aria-hidden="true"
    :class="['pointer-events-none absolute -bottom-8 -right-4 size-40', 'text-neutral-900/[0.045] dark:text-white/[0.04]']"
    :initial="{ scale: 0.9, opacity: 0, x: 20 }"
    :enter="{ scale: 1, opacity: 1, x: 0 }"
    :duration="500"
  >
    <!-- The icon faces right, so it turns over to speak toward the article, and tilts up as the web one does. -->
    <div :class="['i-mingcute:announcement-line size-40 -scale-x-100 rotate-12']" />
  </div>
</template>
