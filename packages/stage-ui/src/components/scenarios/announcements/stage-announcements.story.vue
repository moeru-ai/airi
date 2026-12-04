<script setup lang="ts">
import type { AnnouncementContent } from '../../../composables/announcements'

import AnnouncementCarousel from './announcement-carousel.vue'

const portraitCover = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 280"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#f472b6"/><stop offset="100%" stop-color="#6366f1"/></linearGradient></defs><rect width="180" height="280" rx="20" fill="url(#g)"/><circle cx="90" cy="110" r="44" fill="#ffffff" fill-opacity="0.25"/><rect x="34" y="184" width="112" height="14" rx="7" fill="#ffffff" fill-opacity="0.7"/><rect x="52" y="210" width="76" height="10" rx="5" fill="#ffffff" fill-opacity="0.45"/></svg>',
)}`

const landscapeCover = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 220"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#0ea5e9"/><stop offset="100%" stop-color="#9333ea"/></linearGradient></defs><rect width="420" height="220" rx="18" fill="url(#g)"/><circle cx="330" cy="70" r="46" fill="#ffffff" fill-opacity="0.22"/><rect x="36" y="136" width="190" height="16" rx="8" fill="#ffffff" fill-opacity="0.75"/><rect x="36" y="164" width="130" height="12" rx="6" fill="#ffffff" fill-opacity="0.45"/></svg>',
)}`

const portraitItem: AnnouncementContent = {
  id: 'release-016',
  locale: 'en',
  layout: 'portrait',
  title: 'AIRI 0.16 is live',
  body: 'Account notifications and faster voice setup are ready on Stage Web.',
  coverUrl: portraitCover,
  actionLabel: 'Release notes',
  actionUrl: 'https://example.com/releases/0-16',
  startsAt: '2026-12-01T00:00:00Z',
  endsAt: '',
}

const landscapeItem: AnnouncementContent = {
  id: 'winter-event',
  locale: 'en',
  layout: 'landscape',
  title: 'Winter showcase',
  body: 'Hover or focus this card on desktop to read the full details over the artwork.',
  coverUrl: landscapeCover,
  actionLabel: 'Learn more',
  actionUrl: 'https://example.com/winter',
  startsAt: '2026-12-03T00:00:00Z',
  endsAt: '',
}

const textOnlyItem: AnnouncementContent = {
  id: 'maintenance',
  locale: 'en',
  layout: 'portrait',
  title: 'Scheduled maintenance',
  body: 'Cloud services restart on Sunday at 02:00 UTC for five minutes.',
  coverUrl: '',
  actionLabel: '',
  actionUrl: '',
  startsAt: '2026-12-05T00:00:00Z',
  endsAt: '',
}
</script>

<template>
  <Story title="Announcements / Carousel" group="scenarios" :layout="{ type: 'grid', width: 480 }">
    <Variant title="Portrait with cover and action">
      <div :class="['w-108 max-w-full rounded-3xl bg-neutral-900/90 shadow-xl']">
        <AnnouncementCarousel :items="[portraitItem]" />
      </div>
    </Variant>
    <Variant title="Landscape with cover">
      <div :class="['w-108 max-w-full rounded-3xl bg-neutral-900/90 shadow-xl']">
        <AnnouncementCarousel :items="[landscapeItem]" />
      </div>
    </Variant>
    <Variant title="Text only">
      <div :class="['w-108 max-w-full rounded-3xl bg-neutral-900/90 shadow-xl']">
        <AnnouncementCarousel :items="[textOnlyItem]" />
      </div>
    </Variant>
    <Variant title="Multiple items">
      <div :class="['w-108 max-w-full rounded-3xl bg-neutral-900/90 shadow-xl']">
        <AnnouncementCarousel :items="[portraitItem, landscapeItem, textOnlyItem]" />
      </div>
    </Variant>
    <Variant title="Mobile header card">
      <div :class="['w-88 max-w-full rounded-3xl bg-neutral-900/90 shadow-xl']">
        <AnnouncementCarousel :items="[landscapeItem, portraitItem]" mobile />
      </div>
    </Variant>
  </Story>
</template>
