<script setup lang="ts">
import type { AnnouncementContent } from '../../../composables/announcements'

import AnnouncementBoard from './announcement-board.vue'

function createOutlineCover(width: number, height: number): string {
  const cx = width / 2
  const cy = height / 2
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" fill="none">`,
    `<rect x="0.75" y="0.75" width="${width - 1.5}" height="${height - 1.5}" rx="15.25" fill="#f5f5f5" stroke="#d4d4d4" stroke-width="1.5"/>`,
    `<g transform="translate(${cx - 20} ${cy - 20})" stroke="#a3a3a3" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">`,
    '<rect x="4" y="6" width="32" height="28" rx="5"/>',
    '<circle cx="14.5" cy="15.5" r="2.75"/>',
    '<path d="M5.5 29.5l9.5-9.5a2 2 0 0 1 2.83 0L24 26.2l3.17-3.17a2 2 0 0 1 2.83 0L34.5 27.5"/>',
    '</g>',
    '</svg>',
  ].join('')
  return `data:image/svg+xml,${encodeURIComponent(svg)}`
}

const portraitCover = createOutlineCover(180, 280)
const landscapeCover = createOutlineCover(420, 220)

const releaseItem: AnnouncementContent = {
  id: 'release-016',
  locale: 'en',
  layout: 'landscape',
  autoOpen: true,
  title: 'AIRI 0.16 is live',
  body: 'Account notifications, faster voice setup, and cross-device announcement read sync are ready on Stage Web.\n\nHighlights:\n1. Translucent centered announcement board on desktop.\n2. Title switcher inside the mobile bottom drawer.\n3. Unread indicators stay in sync across devices.',
  coverUrl: landscapeCover,
  actionLabel: 'Release notes',
  actionUrl: 'https://example.com/releases/0-16',
  startsAt: '2026-12-05T00:00:00Z',
  endsAt: '',
}

const portraitItem: AnnouncementContent = {
  id: 'winter-event',
  locale: 'en',
  layout: 'portrait',
  autoOpen: true,
  title: 'Winter showcase',
  body: 'Portrait artwork sits beside the announcement text so long release notes stay readable without scrolling past tall images.',
  coverUrl: portraitCover,
  actionLabel: 'Learn more',
  actionUrl: 'https://example.com/winter',
  startsAt: '2026-12-03T00:00:00Z',
  endsAt: '',
}

const textOnlyItem: AnnouncementContent = {
  id: 'maintenance',
  locale: 'en',
  layout: 'portrait',
  autoOpen: false,
  title: 'Scheduled maintenance',
  body: 'Cloud services restart on Sunday at 02:00 UTC for five minutes.\n\nLocal chat history stays available while Cloud reconnects.',
  coverUrl: '',
  actionLabel: '',
  actionUrl: '',
  startsAt: '2026-12-01T00:00:00Z',
  endsAt: '',
}

const unreadSample = new Set(['winter-event', 'maintenance'])
</script>

<template>
  <Story title="Announcements / Board" group="scenarios" :layout="{ type: 'grid', width: 900, height: 640 }">
    <Variant title="Desktop modal (multiple items)">
      <div :class="['relative h-[540px] w-[860px] max-w-full flex flex-col overflow-hidden rounded-2xl border border-white/70 bg-white/92 shadow-xl backdrop-blur-2xl dark:border-white/[0.08] dark:bg-neutral-900/84']">
        <span aria-hidden="true" :class="['i-mingcute:announcement-line pointer-events-none absolute -bottom-8 -left-4 z-0 size-40 -rotate-12 text-neutral-400/18 dark:text-neutral-500/16']" />
        <header :class="['relative z-1 flex shrink-0 items-center justify-between px-3.5 pb-2 pt-3.5']">
          <span :class="['pl-2.5 font-sans-rounded text-base font-semibold leading-5 tracking-tight text-neutral-900 dark:text-neutral-50']">
            Announcements
          </span>
        </header>
        <AnnouncementBoard
          :items="[releaseItem, portraitItem, textOnlyItem]"
          :unread-ids="unreadSample"
          surface="modal"
          :class="['relative z-1']"
        />
      </div>
    </Variant>
    <Variant title="Desktop modal (single item)">
      <div :class="['relative min-h-[340px] max-h-[560px] w-[580px] max-w-full flex flex-col overflow-hidden rounded-2xl border border-white/70 bg-white/92 shadow-xl backdrop-blur-2xl dark:border-white/[0.08] dark:bg-neutral-900/84']">
        <span aria-hidden="true" :class="['i-mingcute:announcement-line pointer-events-none absolute -bottom-8 -left-4 z-0 size-40 -rotate-12 text-neutral-400/18 dark:text-neutral-500/16']" />
        <header :class="['relative z-1 flex shrink-0 items-center justify-between px-3.5 pb-2 pt-3.5']">
          <span :class="['pl-2.5 font-sans-rounded text-base font-semibold leading-5 tracking-tight text-neutral-900 dark:text-neutral-50']">
            Announcements
          </span>
        </header>
        <AnnouncementBoard :items="[releaseItem]" surface="modal" :class="['relative z-1']" />
      </div>
    </Variant>
    <Variant title="Mobile drawer (multiple items)">
      <div :class="['w-96 max-w-full rounded-t-[32px] bg-neutral-50 px-5 py-4 shadow-xl dark:bg-neutral-900']">
        <AnnouncementBoard
          :items="[releaseItem, portraitItem, textOnlyItem]"
          :unread-ids="unreadSample"
          surface="drawer"
        />
      </div>
    </Variant>
  </Story>
</template>
