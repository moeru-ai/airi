<script setup lang="ts">
import type { AnnouncementContent } from '../../../composables/announcements'

import { intlFormat, parseISO } from 'date-fns'
import { TabsContent, TabsList, TabsRoot, TabsTrigger } from 'reka-ui'
import { computed, ref, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

const props = withDefaults(defineProps<{
  items: AnnouncementContent[]
  /**
   * `modal` renders a desktop reading board with a sidebar list when several announcements exist.
   * `drawer` renders a frameless mobile layout with a horizontal title switcher inside `BottomDrawer`.
   * @default 'modal'
   */
  surface?: 'modal' | 'drawer'
  /** Announcement IDs not yet read by the current user, shown as subtle indicators in the switcher. */
  unreadIds?: ReadonlySet<string>
}>(), { surface: 'modal' })

const emit = defineEmits<{
  /** Fired when the user clicks an announcement's external call-to-action link. */
  actionClick: [item: AnnouncementContent]
}>()

const { locale, t } = useI18n()

const isDrawer = computed(() => props.surface === 'drawer')
const hasMultiple = computed(() => props.items.length > 1)

// Keep the selected ID owned by the host so reopening remembers the last announcement,
// while falling back to the newest active entry when the stored ID is empty or expired.
const selectedId = defineModel<string>('selectedId', { default: '' })
const activeId = computed({
  get: () => {
    const matched = props.items.find(item => item.id === selectedId.value)
    return matched ? matched.id : (props.items[0]?.id ?? '')
  },
  set: (value: string) => {
    selectedId.value = value
  },
})

const currentIndex = computed(() => Math.max(0, props.items.findIndex(item => item.id === activeId.value)))
const selectedItem = computed(() => props.items[currentIndex.value])
const failedCovers = ref(new Set<string>())
const readingPane = useTemplateRef<HTMLElement>('readingPane')

watch(activeId, () => {
  readingPane.value?.scrollTo({ top: 0 })
})

watch(() => props.items.map(item => item.id), (ids) => {
  if (!ids.includes(selectedId.value))
    selectedId.value = ids[0] ?? ''
}, { immediate: true })

function hasCover(item: AnnouncementContent): boolean {
  return Boolean(item.coverUrl) && !failedCovers.value.has(item.coverUrl)
}

function isUnread(id: string): boolean {
  return Boolean(props.unreadIds?.has(id))
}

function markCoverFailed(coverUrl: string) {
  const next = new Set(failedCovers.value)
  next.add(coverUrl)
  failedCovers.value = next
}

function formatShortDate(startsAt: string): string {
  return intlFormat(parseISO(startsAt), { month: '2-digit', day: '2-digit' }, { locale: locale.value })
}

function formatFullDate(startsAt: string): string {
  return intlFormat(parseISO(startsAt), { year: 'numeric', month: '2-digit', day: '2-digit' }, { locale: locale.value })
}
</script>

<template>
  <!-- Mobile BottomDrawer layout: calm header, horizontal title pills, and full-width detail reading. -->
  <div
    v-if="isDrawer && selectedItem"
    :class="['flex flex-col text-neutral-900 dark:text-neutral-100']"
  >
    <div :class="['mb-3 flex items-center justify-between gap-3']">
      <div :class="['flex items-center gap-1.5']">
        <slot name="leading" />
        <span :class="['text-base font-semibold tracking-tight text-neutral-900 dark:text-neutral-100']">
          {{ t('stage.announcements.title') }}
        </span>
      </div>
      <span
        v-if="hasMultiple"
        :class="['text-xs font-medium tabular-nums text-neutral-500 dark:text-neutral-400']"
      >
        {{ currentIndex + 1 }}/{{ items.length }}
      </span>
    </div>

    <TabsRoot
      v-if="hasMultiple"
      v-model="activeId"
      orientation="horizontal"
      :class="['mb-4']"
    >
      <TabsList
        :aria-label="t('stage.announcements.title')"
        :class="['flex items-center gap-2 overflow-x-auto pb-1 scrollbar-none']"
      >
        <TabsTrigger
          v-for="item in items"
          :key="item.id"
          :value="item.id"
          :class="[
            'inline-flex max-w-48 shrink-0 items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors',
            'bg-neutral-900/5 text-neutral-600 hover:bg-neutral-900/8 hover:text-neutral-900',
            'dark:bg-white/8 dark:text-neutral-300 dark:hover:bg-white/12 dark:hover:text-neutral-50',
            'data-[state=active]:bg-primary-500/14 data-[state=active]:text-primary-700',
            'dark:data-[state=active]:bg-primary-400/22 dark:data-[state=active]:text-primary-200',
            'focus-visible:outline-2 focus-visible:outline-primary-500',
          ]"
        >
          <span :class="['truncate']">{{ item.title }}</span>
          <span
            v-if="isUnread(item.id)"
            aria-hidden="true"
            :class="['size-1.5 shrink-0 rounded-full bg-primary-500 dark:bg-primary-400']"
          />
        </TabsTrigger>
      </TabsList>
    </TabsRoot>

    <article
      :key="selectedItem.id"
      :aria-label="selectedItem.title"
      :class="['min-w-0 break-words pb-1']"
    >
      <div
        v-if="selectedItem.layout === 'portrait' && hasCover(selectedItem)"
        :class="['flex items-start gap-4']"
      >
        <div :class="['min-w-0 flex flex-1 flex-col gap-1.5']">
          <div :class="['flex items-center gap-1.5 text-xs font-medium tabular-nums text-neutral-500 dark:text-neutral-400']">
            <span aria-hidden="true" :class="['i-solar:calendar-mark-bold-duotone size-3.5 text-primary-500 dark:text-primary-400']" />
            <time :datetime="selectedItem.startsAt">{{ formatFullDate(selectedItem.startsAt) }}</time>
          </div>
          <h2 :class="['text-lg font-semibold leading-snug text-neutral-900 dark:text-neutral-50']">
            {{ selectedItem.title }}
          </h2>
          <p :class="['whitespace-pre-wrap text-sm leading-relaxed text-neutral-600 dark:text-neutral-300']">
            {{ selectedItem.body }}
          </p>
          <div v-if="selectedItem.actionUrl && selectedItem.actionLabel" :class="['pt-2.5']">
            <a
              :href="selectedItem.actionUrl"
              target="_blank"
              rel="noopener noreferrer"
              :class="[
                'inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-sm font-medium transition-colors',
                'bg-primary-500/12 text-primary-700 hover:bg-primary-500/20',
                'dark:bg-primary-400/18 dark:text-primary-200 dark:hover:bg-primary-400/28',
                'focus-visible:outline-2 focus-visible:outline-primary-500',
              ]"
              @click="emit('actionClick', selectedItem)"
            >
              <span>{{ selectedItem.actionLabel }}</span>
              <span aria-hidden="true" :class="['i-solar:arrow-right-up-linear size-4']" />
            </a>
          </div>
        </div>
        <div :class="['w-26 shrink-0 overflow-hidden rounded-2xl bg-neutral-950/[0.03] dark:bg-white/[0.04]']">
          <img
            :key="selectedItem.coverUrl"
            :src="selectedItem.coverUrl"
            :alt="t('stage.announcements.cover')"
            referrerpolicy="no-referrer"
            :class="['h-auto w-full object-contain']"
            @error="markCoverFailed(selectedItem.coverUrl)"
          >
        </div>
      </div>

      <div v-else :class="['flex flex-col gap-3']">
        <div
          v-if="hasCover(selectedItem)"
          :class="['overflow-hidden rounded-2xl bg-neutral-950/[0.03] dark:bg-white/[0.04]']"
        >
          <img
            :key="selectedItem.coverUrl"
            :src="selectedItem.coverUrl"
            :alt="t('stage.announcements.cover')"
            referrerpolicy="no-referrer"
            :class="['max-h-44 w-full object-contain']"
            @error="markCoverFailed(selectedItem.coverUrl)"
          >
        </div>
        <div :class="['flex flex-col gap-1.5']">
          <div :class="['flex items-center gap-1.5 text-xs font-medium tabular-nums text-neutral-500 dark:text-neutral-400']">
            <span aria-hidden="true" :class="['i-solar:calendar-mark-bold-duotone size-3.5 text-primary-500 dark:text-primary-400']" />
            <time :datetime="selectedItem.startsAt">{{ formatFullDate(selectedItem.startsAt) }}</time>
          </div>
          <h2 :class="['text-lg font-semibold leading-snug text-neutral-900 dark:text-neutral-50']">
            {{ selectedItem.title }}
          </h2>
          <p :class="['whitespace-pre-wrap text-sm leading-relaxed text-neutral-600 dark:text-neutral-300']">
            {{ selectedItem.body }}
          </p>
          <div v-if="selectedItem.actionUrl && selectedItem.actionLabel" :class="['pt-2.5']">
            <a
              :href="selectedItem.actionUrl"
              target="_blank"
              rel="noopener noreferrer"
              :class="[
                'inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-sm font-medium transition-colors',
                'bg-primary-500/12 text-primary-700 hover:bg-primary-500/20',
                'dark:bg-primary-400/18 dark:text-primary-200 dark:hover:bg-primary-400/28',
                'focus-visible:outline-2 focus-visible:outline-primary-500',
              ]"
              @click="emit('actionClick', selectedItem)"
            >
              <span>{{ selectedItem.actionLabel }}</span>
              <span aria-hidden="true" :class="['i-solar:arrow-right-up-linear size-4']" />
            </a>
          </div>
        </div>
      </div>
    </article>
  </div>

  <!-- Desktop centered modal: two-column sidebar + reading pane when multiple announcements exist. -->
  <TabsRoot
    v-else-if="hasMultiple"
    v-model="activeId"
    orientation="vertical"
    :class="['min-h-0 flex flex-1 overflow-hidden text-neutral-900 dark:text-neutral-100']"
  >
    <TabsList
      :aria-label="t('stage.announcements.title')"
      :class="[
        'w-66 shrink-0 flex flex-col gap-1.5 overflow-y-auto overscroll-contain p-3',
        'bg-neutral-950/[0.03] dark:bg-black/22',
      ]"
    >
      <TabsTrigger
        v-for="item in items"
        :key="item.id"
        :value="item.id"
        :class="[
          'group relative w-full overflow-hidden rounded-xl px-3.5 py-2.5 text-left transition-colors duration-150',
          'text-neutral-600 hover:bg-neutral-900/5 hover:text-neutral-900',
          'dark:text-neutral-300 dark:hover:bg-white/6 dark:hover:text-neutral-50',
          'data-[state=active]:bg-white/95 data-[state=active]:text-neutral-900 data-[state=active]:shadow-sm',
          'dark:data-[state=active]:bg-primary-500/20 dark:data-[state=active]:text-neutral-50',
          'focus-visible:outline-2 focus-visible:outline-primary-500',
        ]"
      >
        <span
          v-if="item.id === activeId"
          aria-hidden="true"
          :class="['absolute inset-y-2.5 left-1.5 z-2 w-1 rounded-full bg-primary-500 dark:bg-primary-400']"
        />
        <img
          v-if="item.id === activeId && hasCover(item)"
          :src="item.coverUrl"
          alt=""
          aria-hidden="true"
          referrerpolicy="no-referrer"
          :class="[
            'pointer-events-none absolute inset-0 h-full w-full object-cover opacity-20 dark:opacity-25',
            '[-webkit-mask-image:linear-gradient(to_right,transparent_0%,rgba(0,0,0,0.45)_55%,black_100%)]',
            '[mask-image:linear-gradient(to_right,transparent_0%,rgba(0,0,0,0.45)_55%,black_100%)]',
          ]"
          @error="markCoverFailed(item.coverUrl)"
        >
        <div :class="['relative z-1 pl-2']">
          <div :class="['flex items-start justify-between gap-2']">
            <span :class="['line-clamp-2 text-sm font-medium leading-snug']">
              {{ item.title }}
            </span>
            <span
              v-if="isUnread(item.id)"
              aria-hidden="true"
              :class="['mt-1.5 size-2 shrink-0 rounded-full bg-primary-500 dark:bg-primary-400']"
            />
          </div>
          <time
            :datetime="item.startsAt"
            :class="[
              'mt-1 block text-xs tabular-nums',
              item.id === activeId
                ? 'text-neutral-500 dark:text-primary-200/80'
                : 'text-neutral-400 dark:text-neutral-500',
            ]"
          >
            {{ formatShortDate(item.startsAt) }}
          </time>
        </div>
      </TabsTrigger>
    </TabsList>

    <div ref="readingPane" :class="['min-w-0 flex-1 overflow-y-auto overscroll-contain']">
      <TabsContent
        v-for="item in items"
        :key="item.id"
        :value="item.id"
        :class="['px-7 py-6 outline-none']"
      >
        <article :aria-label="item.title" :class="['min-w-0 break-words']">
          <h2 :class="['text-xl font-semibold leading-snug tracking-tight text-neutral-900 dark:text-neutral-50']">
            {{ item.title }}
          </h2>
          <div :class="['mt-2 flex items-center gap-1.5 text-xs font-medium tabular-nums text-neutral-500 dark:text-neutral-400']">
            <span aria-hidden="true" :class="['i-solar:calendar-mark-bold-duotone size-3.5 text-primary-500 dark:text-primary-400']" />
            <time :datetime="item.startsAt">{{ formatFullDate(item.startsAt) }}</time>
          </div>
          <div :class="['my-4 h-px bg-neutral-900/6 dark:bg-white/8']" />

          <div
            v-if="item.layout === 'portrait' && hasCover(item)"
            :class="['flex items-start gap-6']"
          >
            <p :class="['min-w-0 flex-1 whitespace-pre-wrap text-sm leading-7 text-neutral-700 dark:text-neutral-300']">
              {{ item.body }}
            </p>
            <div :class="['w-40 shrink-0 overflow-hidden rounded-2xl bg-neutral-950/[0.03] dark:bg-white/[0.04]']">
              <img
                :key="item.coverUrl"
                :src="item.coverUrl"
                :alt="t('stage.announcements.cover')"
                referrerpolicy="no-referrer"
                :class="['h-auto w-full object-contain']"
                @error="markCoverFailed(item.coverUrl)"
              >
            </div>
          </div>

          <template v-else>
            <div
              v-if="hasCover(item)"
              :class="['mb-4 overflow-hidden rounded-2xl bg-neutral-950/[0.03] dark:bg-white/[0.04]']"
            >
              <img
                :key="item.coverUrl"
                :src="item.coverUrl"
                :alt="t('stage.announcements.cover')"
                referrerpolicy="no-referrer"
                :class="['max-h-56 w-full object-contain']"
                @error="markCoverFailed(item.coverUrl)"
              >
            </div>
            <p :class="['whitespace-pre-wrap text-sm leading-7 text-neutral-700 dark:text-neutral-300']">
              {{ item.body }}
            </p>
          </template>

          <div v-if="item.actionUrl && item.actionLabel" :class="['mt-6']">
            <a
              :href="item.actionUrl"
              target="_blank"
              rel="noopener noreferrer"
              :class="[
                'inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-sm font-medium transition-colors',
                'bg-primary-500/12 text-primary-700 hover:bg-primary-500/20',
                'dark:bg-primary-400/18 dark:text-primary-200 dark:hover:bg-primary-400/28',
                'focus-visible:outline-2 focus-visible:outline-primary-500',
              ]"
              @click="emit('actionClick', item)"
            >
              <span>{{ item.actionLabel }}</span>
              <span aria-hidden="true" :class="['i-solar:arrow-right-up-linear size-4']" />
            </a>
          </div>
        </article>
      </TabsContent>
    </div>
  </TabsRoot>

  <!-- Desktop centered modal: single-column reading view when only one announcement is active. -->
  <div
    v-else-if="selectedItem"
    :class="['min-h-0 flex flex-1 flex-col overflow-y-auto overscroll-contain px-7 py-6 text-neutral-900 dark:text-neutral-100']"
  >
    <article :aria-label="selectedItem.title" :class="['min-w-0 flex flex-1 flex-col break-words']">
      <h2 :class="['text-xl font-semibold leading-snug tracking-tight text-neutral-900 dark:text-neutral-50']">
        {{ selectedItem.title }}
      </h2>
      <div :class="['mt-2 flex items-center gap-1.5 text-xs font-medium tabular-nums text-neutral-500 dark:text-neutral-400']">
        <span aria-hidden="true" :class="['i-solar:calendar-mark-bold-duotone size-3.5 text-primary-500 dark:text-primary-400']" />
        <time :datetime="selectedItem.startsAt">{{ formatFullDate(selectedItem.startsAt) }}</time>
      </div>
      <div :class="['my-4 h-px bg-neutral-900/6 dark:bg-white/8']" />

      <div
        v-if="selectedItem.layout === 'portrait' && hasCover(selectedItem)"
        :class="['flex items-start gap-6']"
      >
        <p :class="['min-w-0 flex-1 whitespace-pre-wrap text-sm leading-7 text-neutral-700 dark:text-neutral-300']">
          {{ selectedItem.body }}
        </p>
        <div :class="['w-38 shrink-0 overflow-hidden rounded-2xl bg-neutral-950/[0.03] dark:bg-white/[0.04]']">
          <img
            :key="selectedItem.coverUrl"
            :src="selectedItem.coverUrl"
            :alt="t('stage.announcements.cover')"
            referrerpolicy="no-referrer"
            :class="['h-auto w-full object-contain']"
            @error="markCoverFailed(selectedItem.coverUrl)"
          >
        </div>
      </div>

      <template v-else>
        <div
          v-if="hasCover(selectedItem)"
          :class="['mb-4 overflow-hidden rounded-2xl bg-neutral-950/[0.03] dark:bg-white/[0.04]']"
        >
          <img
            :key="selectedItem.coverUrl"
            :src="selectedItem.coverUrl"
            :alt="t('stage.announcements.cover')"
            referrerpolicy="no-referrer"
            :class="['max-h-56 w-full object-contain']"
            @error="markCoverFailed(selectedItem.coverUrl)"
          >
        </div>
        <p :class="['whitespace-pre-wrap text-sm leading-7 text-neutral-700 dark:text-neutral-300']">
          {{ selectedItem.body }}
        </p>
      </template>

      <div v-if="selectedItem.actionUrl && selectedItem.actionLabel" :class="['mt-auto pt-6']">
        <a
          :href="selectedItem.actionUrl"
          target="_blank"
          rel="noopener noreferrer"
          :class="[
            'inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-sm font-medium transition-colors',
            'bg-primary-500/12 text-primary-700 hover:bg-primary-500/20',
            'dark:bg-primary-400/18 dark:text-primary-200 dark:hover:bg-primary-400/28',
            'focus-visible:outline-2 focus-visible:outline-primary-500',
          ]"
          @click="emit('actionClick', selectedItem)"
        >
          <span>{{ selectedItem.actionLabel }}</span>
          <span aria-hidden="true" :class="['i-solar:arrow-right-up-linear size-4']" />
        </a>
      </div>
    </article>
  </div>
</template>
