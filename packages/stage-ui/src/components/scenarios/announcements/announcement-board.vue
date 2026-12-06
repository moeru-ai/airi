<script setup lang="ts">
import type { AnnouncementContent } from '../../../composables/announcements'

import { Badge, GhostButton, ListItemButton, ScrollableArea } from '@proj-airi/ui'
import { intlFormat, parseISO } from 'date-fns'
import { TabsContent, TabsList, TabsRoot, TabsTrigger } from 'reka-ui'
import { computed, ref, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import AnnouncementArticle from './announcement-article.vue'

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
const readingPane = useTemplateRef<InstanceType<typeof ScrollableArea>>('readingPane')

watch(activeId, () => {
  readingPane.value?.viewport?.scrollTo({ top: 0 })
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
        <span :class="['font-sans-rounded text-base font-semibold tracking-tight text-neutral-900 dark:text-neutral-100']">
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
        <TabsTrigger v-for="item in items" :key="item.id" :value="item.id" as-child>
          <GhostButton size="sm" :active="item.id === activeId" :class="['max-w-48 shrink-0 rounded-full!']">
            <span :class="['truncate']">{{ item.title }}</span>
            <Badge v-if="isUnread(item.id)" dot />
          </GhostButton>
        </TabsTrigger>
      </TabsList>
    </TabsRoot>

    <AnnouncementArticle
      :key="selectedItem.id"
      :item="selectedItem"
      variant="compact"
      :cover-failed="!hasCover(selectedItem)"
      @action-click="emit('actionClick', $event)"
      @cover-error="markCoverFailed"
    />
  </div>

  <!-- Desktop centered modal: inset sidebar list + reading pane when multiple announcements exist. -->
  <TabsRoot
    v-else-if="hasMultiple"
    v-model="activeId"
    orientation="vertical"
    :class="['min-h-0 flex flex-1 overflow-hidden text-neutral-900 dark:text-neutral-100']"
  >
    <TabsList
      :aria-label="t('stage.announcements.title')"
      :class="[
        'm-2.5 mr-0 w-62 shrink-0 flex flex-col gap-1 overflow-y-auto overscroll-contain rounded-xl p-1.5',
        'bg-neutral-200/55 dark:bg-neutral-800/60',
      ]"
    >
      <TabsTrigger v-for="item in items" :key="item.id" :value="item.id" as-child>
        <ListItemButton :title="item.title" :selected="item.id === activeId">
          <template v-if="item.id === activeId && hasCover(item)" #background>
            <img
              :src="item.coverUrl"
              alt=""
              referrerpolicy="no-referrer"
              :class="[
                'h-full w-full object-cover opacity-20 dark:opacity-25',
                '[-webkit-mask-image:linear-gradient(to_right,transparent_0%,rgba(0,0,0,0.45)_55%,black_100%)]',
                '[mask-image:linear-gradient(to_right,transparent_0%,rgba(0,0,0,0.45)_55%,black_100%)]',
              ]"
              @error="markCoverFailed(item.coverUrl)"
            >
          </template>
          <template v-if="isUnread(item.id)" #trailing>
            <Badge dot />
          </template>
          <template #description>
            <time :datetime="item.startsAt">{{ formatShortDate(item.startsAt) }}</time>
          </template>
        </ListItemButton>
      </TabsTrigger>
    </TabsList>

    <ScrollableArea ref="readingPane" :class="['min-w-0 flex-1']">
      <TabsContent
        v-for="item in items"
        :key="item.id"
        :value="item.id"
        :class="['flex min-h-full flex-col px-6 py-4 outline-none']"
      >
        <AnnouncementArticle
          :item="item"
          variant="reading"
          :cover-failed="!hasCover(item)"
          @action-click="emit('actionClick', $event)"
          @cover-error="markCoverFailed"
        />
      </TabsContent>
    </ScrollableArea>
  </TabsRoot>

  <!-- Desktop centered modal: single-column reading view when only one announcement is active. -->
  <ScrollableArea
    v-else-if="selectedItem"
    content-as-child
    :class="['min-h-0 flex-1 text-neutral-900 dark:text-neutral-100']"
  >
    <div :class="['flex min-h-full flex-col px-6 py-4']">
      <AnnouncementArticle
        :item="selectedItem"
        variant="reading"
        :cover-failed="!hasCover(selectedItem)"
        @action-click="emit('actionClick', $event)"
        @cover-error="markCoverFailed"
      />
    </div>
  </ScrollableArea>
</template>
