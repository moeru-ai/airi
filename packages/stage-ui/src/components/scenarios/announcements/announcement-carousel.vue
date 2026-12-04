<script setup lang="ts">
import type { AnnouncementContent } from '../../../composables/announcements'

import useEmblaCarousel from 'embla-carousel-vue'

import { useMediaQuery } from '@vueuse/core'
import { intlFormat, parseISO } from 'date-fns'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { usePromoBannerLayout } from '../hologram/use-promo-banner-layout'

const props = withDefaults(defineProps<{
  items: AnnouncementContent[]
  /**
   * `floating` renders inside a translucent desktop popover over the stage.
   * `drawer` renders frameless inside a mobile `BottomDrawer`. @default 'floating'
   */
  surface?: 'floating' | 'drawer'
  /** Keyboard-opened panels stay on the selected announcement until closed. @default false */
  paused?: boolean
}>(), { surface: 'floating', paused: false })

const { locale, t } = useI18n()
const { buttonClass, titleClass, descriptionClass, metaClass } = usePromoBannerLayout(locale)

const isDrawer = computed(() => props.surface === 'drawer')

// The parent retains the selected ID while the surface is closed. Its position is
// derived from the latest publication list so earlier expirations cannot skip it.
const selectedId = defineModel<string>('selectedId', { default: '' })
const current = computed(() => Math.max(0, props.items.findIndex(item => item.id === selectedId.value)))
const failedCovers = ref(new Set<string>())
const [_emblaRef, emblaApi] = useEmblaCarousel({ loop: true, slideChanges: false })

// Touch readers cannot keep hover active while reading or scrolling.
const canAutoplay = useMediaQuery('(hover: hover) and (pointer: fine)')
const prefersReducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)')
const hovered = ref(false)
const focused = ref(false)
let autoplayTimer: ReturnType<typeof setInterval> | undefined

function formatStartDate(startsAt: string): string {
  return intlFormat(parseISO(startsAt), { month: '2-digit', day: '2-digit' }, { locale: locale.value })
}

function markCoverFailed(coverUrl: string) {
  const next = new Set(failedCovers.value)
  next.add(coverUrl)
  failedCovers.value = next
}

function selectSlide(index: number) {
  // Drawer collapses offscreen slides to keep sheet height tight, so jump directly
  // instead of scrolling past a collapsed slide. Reduced motion also skips glide.
  emblaApi.value?.goTo(index, isDrawer.value || prefersReducedMotion.value)
}

// The mounted carousel owns autoplay. Reading with a pointer or keyboard pauses
// it. Unmounting the carousel clears the timer.
function updateFocus(event: FocusEvent) {
  const target = event.type === 'focusout' ? event.relatedTarget : event.target
  focused.value = target instanceof Element
    && event.currentTarget instanceof Element
    && event.currentTarget.contains(target)
    && target.matches(':focus-visible')
}

function stopAutoplay() {
  clearInterval(autoplayTimer)
  autoplayTimer = undefined
}

// Expiry updates the announcement list each second. Watch the playback decision
// so those updates do not restart the five-second timer.
const autoplayEnabled = computed(() =>
  canAutoplay.value
  && !props.paused
  && !isDrawer.value
  && !hovered.value
  && !focused.value
  && !!emblaApi.value
  && props.items.length > 1,
)

watch(autoplayEnabled, (enabled) => {
  stopAutoplay()
  if (enabled)
    autoplayTimer = setInterval(() => emblaApi.value?.goToNext(prefersReducedMotion.value), 5000)
})

watch(emblaApi, (api, _, onCleanup) => {
  if (!api)
    return

  const syncIndex = () => {
    const item = props.items[api.selectedSnap()]
    if (item)
      selectedId.value = item.id
  }

  api.goTo(current.value, true)
  api.on('select', syncIndex)
  api.on('reinit', syncIndex)

  onCleanup(() => {
    api.off('select', syncIndex)
    api.off('reinit', syncIndex)
  })
})

// Own slide-list reinitialization instead of Embla's mutation observer, which
// preserves a numeric snap. Wait for Vue's DOM update, then apply the ID's new
// position. Only removal of the selected item falls back to the first entry.
watch(() => props.items.map(item => item.id), (ids, previousIds) => {
  if (!ids.includes(selectedId.value))
    selectedId.value = ids[0] ?? ''
  if (previousIds && ids.length === previousIds.length && ids.every((id, index) => id === previousIds[index]))
    return
  emblaApi.value?.reInit({ startSnap: current.value })
}, { flush: 'post', immediate: true })

onBeforeUnmount(stopAutoplay)
</script>

<template>
  <div
    :class="[
      'overflow-hidden text-neutral-900 dark:text-neutral-100',
      isDrawer ? '' : 'rounded-[28px]',
    ]"
    @mouseenter="hovered = true"
    @mouseleave="hovered = false"
    @click="focused = $event.detail === 0"
    @focusin="updateFocus"
    @focusout="updateFocus"
  >
    <!-- Drawer header stays calm and frameless, aligning the title and slide indicators on one row. -->
    <div
      v-if="isDrawer"
      :class="['mb-3 flex items-center justify-between gap-3']"
    >
      <span :class="['text-base font-semibold tracking-tight text-neutral-900 dark:text-neutral-100']">
        {{ t('stage.announcements.title') }}
      </span>
      <div v-if="items.length > 1" :class="['flex items-center gap-1.5']">
        <span :class="['text-xs font-medium tabular-nums text-neutral-500 dark:text-neutral-400']">
          {{ current + 1 }}/{{ items.length }}
        </span>
        <div :class="['flex items-center']">
          <button
            v-for="(item, index) in items"
            :key="item.id"
            type="button"
            :aria-label="item.title"
            :aria-current="index === current ? 'true' : undefined"
            :class="[
              'h-6 min-w-5 flex shrink-0 items-center justify-center rounded-full',
              'focus-visible:outline-2 focus-visible:outline-primary-500',
            ]"
            @click="selectSlide(index)"
          >
            <span
              :class="[
                'h-2 rounded-full transition-[width,background-color] duration-150 motion-reduce:transition-none',
                index === current
                  ? 'w-5 bg-primary-500 dark:bg-primary-300'
                  : 'w-2 bg-neutral-400/40 dark:bg-neutral-500/45',
              ]"
            />
          </button>
        </div>
      </div>
    </div>

    <div ref="_emblaRef" :class="['overflow-hidden', isDrawer ? 'rounded-2xl' : 'rounded-[28px]']">
      <div :class="['flex touch-pan-y items-start']">
        <article
          v-for="(item, index) in items"
          :key="item.id"
          :aria-label="item.title"
          :aria-hidden="index !== current"
          :inert="index !== current"
          :tabindex="index === current ? 0 : -1"
          :data-layout="item.layout"
          :data-drawer="isDrawer"
          :data-cover="!!item.coverUrl && !failedCovers.has(item.coverUrl)"
          :class="[
            'announcement-slide relative min-w-0 flex-[0_0_100%] break-words outline-none',
            isDrawer ? 'pb-1' : 'h-60',
          ]"
        >
          <!-- Drawer layout: frameless, generous spacing, zero nested card box. -->
          <template v-if="isDrawer">
            <div
              v-if="item.layout === 'landscape'"
              :class="['flex flex-col gap-3.5']"
            >
              <div
                v-if="item.coverUrl && !failedCovers.has(item.coverUrl)"
                :class="['h-44 w-full overflow-hidden rounded-2xl']"
              >
                <img
                  v-if="index === current"
                  :key="item.coverUrl"
                  :src="item.coverUrl"
                  :alt="t('stage.announcements.cover')"
                  referrerpolicy="no-referrer"
                  :class="['h-full w-full object-contain']"
                  @error="markCoverFailed(item.coverUrl)"
                >
              </div>
              <div :class="['flex flex-col gap-1.5']">
                <div :class="['flex items-center gap-1.5 text-neutral-500 dark:text-neutral-400', metaClass]">
                  <span aria-hidden="true" :class="['i-solar:calendar-mark-bold-duotone text-[13px] text-primary-500 dark:text-primary-300']" />
                  <time :datetime="item.startsAt">{{ formatStartDate(item.startsAt) }}</time>
                </div>
                <h2 :class="['text-lg font-semibold leading-snug text-neutral-900 dark:text-neutral-50']">
                  {{ item.title }}
                </h2>
                <p :class="['whitespace-pre-wrap text-sm leading-relaxed text-neutral-600 dark:text-neutral-300']">
                  {{ item.body }}
                </p>
                <div v-if="item.actionUrl && item.actionLabel" :class="['pt-2']">
                  <a
                    :href="item.actionUrl"
                    target="_blank"
                    rel="noopener noreferrer"
                    :class="[
                      'inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-sm font-medium',
                      'bg-primary-500/12 text-primary-700 hover:bg-primary-500/20 transition-colors',
                      'dark:bg-primary-400/18 dark:text-primary-200 dark:hover:bg-primary-400/28',
                      'focus-visible:outline-2 focus-visible:outline-primary-500',
                    ]"
                  >
                    <span>{{ item.actionLabel }}</span>
                    <span aria-hidden="true" :class="['i-solar:arrow-right-up-linear size-4']" />
                  </a>
                </div>
              </div>
            </div>

            <div
              v-else
              :class="['flex items-stretch gap-4']"
            >
              <div :class="['min-w-0 flex flex-1 flex-col gap-1.5']">
                <div :class="['flex items-center gap-1.5 text-neutral-500 dark:text-neutral-400', metaClass]">
                  <span aria-hidden="true" :class="['i-solar:calendar-mark-bold-duotone text-[13px] text-primary-500 dark:text-primary-300']" />
                  <time :datetime="item.startsAt">{{ formatStartDate(item.startsAt) }}</time>
                </div>
                <h2 :class="['text-lg font-semibold leading-snug text-neutral-900 dark:text-neutral-50']">
                  {{ item.title }}
                </h2>
                <p :class="['whitespace-pre-wrap text-sm leading-relaxed text-neutral-600 dark:text-neutral-300']">
                  {{ item.body }}
                </p>
                <div v-if="item.actionUrl && item.actionLabel" :class="['mt-auto pt-2.5']">
                  <a
                    :href="item.actionUrl"
                    target="_blank"
                    rel="noopener noreferrer"
                    :class="[
                      'inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-sm font-medium',
                      'bg-primary-500/12 text-primary-700 hover:bg-primary-500/20 transition-colors',
                      'dark:bg-primary-400/18 dark:text-primary-200 dark:hover:bg-primary-400/28',
                      'focus-visible:outline-2 focus-visible:outline-primary-500',
                    ]"
                  >
                    <span>{{ item.actionLabel }}</span>
                    <span aria-hidden="true" :class="['i-solar:arrow-right-up-linear size-4']" />
                  </a>
                </div>
              </div>
              <div
                v-if="item.coverUrl && !failedCovers.has(item.coverUrl)"
                :class="['w-26 shrink-0 overflow-hidden rounded-2xl']"
              >
                <img
                  v-if="index === current"
                  :key="item.coverUrl"
                  :src="item.coverUrl"
                  :alt="t('stage.announcements.cover')"
                  referrerpolicy="no-referrer"
                  :class="['h-full w-full object-contain']"
                  @error="markCoverFailed(item.coverUrl)"
                >
              </div>
            </div>
          </template>

          <!-- Floating desktop glass layout: theme-aware translucent tint and crisp legibility. -->
          <template v-else>
            <div
              :class="[
                'pointer-events-none absolute inset-0',
                'bg-gradient-to-br from-primary-300/18 via-transparent to-transparent',
                'dark:from-primary-500/14',
              ]"
            />
            <div
              v-if="item.coverUrl && !failedCovers.has(item.coverUrl)"
              :class="[
                'absolute overflow-hidden rounded-2xl',
                item.layout === 'portrait'
                  ? 'inset-y-3 right-3 w-24'
                  : 'inset-3',
              ]"
            >
              <img
                v-if="index === current"
                :key="item.coverUrl"
                :src="item.coverUrl"
                :alt="t('stage.announcements.cover')"
                referrerpolicy="no-referrer"
                :class="['h-full w-full object-contain']"
                @error="markCoverFailed(item.coverUrl)"
              >
            </div>
            <div
              :class="[
                'announcement-text absolute inset-0 px-4.5 pb-4.5 pt-4 transition-opacity duration-200',
                item.layout === 'portrait' && item.coverUrl && !failedCovers.has(item.coverUrl) ? 'right-29' : 'pr-12',
                item.layout === 'landscape'
                  ? 'bg-white/86 backdrop-blur-md dark:bg-neutral-950/82'
                  : '',
              ]"
            >
              <div :class="['h-full flex flex-col overflow-y-auto overscroll-contain']">
                <div :class="['mb-2.5 flex items-center gap-1.5 text-neutral-500 dark:text-neutral-400', metaClass]">
                  <span aria-hidden="true" :class="['i-solar:calendar-mark-bold-duotone text-[13px] text-primary-500 dark:text-primary-300']" />
                  <time :datetime="item.startsAt">{{ formatStartDate(item.startsAt) }}</time>
                </div>
                <h2 :class="['text-neutral-900 dark:text-neutral-50', titleClass]">
                  {{ item.title }}
                </h2>
                <p :class="['mt-1.5 whitespace-pre-wrap text-neutral-600 dark:text-neutral-300', descriptionClass]">
                  {{ item.body }}
                </p>
                <div v-if="item.actionUrl && item.actionLabel" :class="['mt-auto pt-3']">
                  <a
                    :href="item.actionUrl"
                    target="_blank"
                    rel="noopener noreferrer"
                    :class="[
                      'inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 transition-colors',
                      'bg-primary-500/12 text-primary-700 hover:bg-primary-500/20',
                      'dark:bg-primary-400/18 dark:text-primary-200 dark:hover:bg-primary-400/28',
                      'focus-visible:outline-2 focus-visible:outline-primary-500',
                      buttonClass,
                    ]"
                  >
                    <span>{{ item.actionLabel }}</span>
                    <span aria-hidden="true" :class="['i-solar:arrow-right-up-linear size-3.5']" />
                  </a>
                </div>
              </div>
            </div>
          </template>
        </article>
      </div>
    </div>

    <div
      v-if="!isDrawer && items.length > 1"
      :class="['flex items-center justify-end gap-2 px-3.5 pb-1.5 pt-0.5']"
    >
      <span :class="['shrink-0 text-[11px] font-600 tabular-nums text-neutral-500 dark:text-neutral-400']">
        {{ current + 1 }}/{{ items.length }}
      </span>
      <div :class="['min-w-0 flex items-center overflow-x-auto']">
        <button
          v-for="(item, index) in items"
          :key="item.id"
          type="button"
          :aria-label="item.title"
          :aria-current="index === current ? 'true' : undefined"
          :class="[
            'h-6 min-w-6 flex shrink-0 items-center justify-center rounded-full',
            'focus-visible:outline-2 focus-visible:outline-primary-500',
          ]"
          @click="selectSlide(index)"
        >
          <span
            :class="[
              'h-2 rounded-full transition-all',
              index === current
                ? 'w-5 bg-primary-500 dark:bg-primary-300'
                : 'w-2 bg-neutral-400/40 dark:bg-neutral-500/45',
            ]"
          />
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* Only the selected drawer slide determines the sheet height. Offscreen slides
   keep their width for Embla navigation without leaving blank space below it. */
.announcement-slide[data-drawer='true'][aria-hidden='true'] {
  height: 0;
  min-height: 0;
  overflow: hidden;
}

/* Touch devices show text without hover. Keyboard focus reveals the same overlay
   as the pointer, and missing covers always leave the announcement readable. */
@media (hover: hover) and (pointer: fine) {
  .announcement-slide[data-layout='landscape'][data-cover='true'][data-drawer='false']:not(:hover):not(:focus-within) .announcement-text {
    opacity: 0;
    pointer-events: none;
  }
}
</style>
