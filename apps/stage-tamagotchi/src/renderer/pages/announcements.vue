<script setup lang="ts">
import type { AnnouncementContent } from '@proj-airi/stage-ui/composables/announcements'

import { AnnouncementBoard } from '@proj-airi/stage-ui/components'
import { useAnalytics } from '@proj-airi/stage-ui/composables/use-analytics'
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import WindowTitleBar from '../components/Window/TitleBar.vue'

import { useDesktopAnnouncements } from '../composables/use-desktop-announcements'

/**
 * The announcements window of the desktop app. The user opens it from the app menu of the Controls Island.
 * An announcement counts as read when it shows here.
 */
const { t } = useI18n()
const { trackAnnouncementViewed, trackAnnouncementActionClicked } = useAnalytics()
const { announcements, unreadIds, markSeen } = useDesktopAnnouncements()
const selectedId = ref('')
const viewed = new Set<string>()

watch([selectedId, announcements], ([id, items]) => {
  const visible = items.find(item => item.id === id) ?? items[0]
  if (!visible)
    return
  markSeen(visible.id)
  if (viewed.has(visible.id))
    return
  viewed.add(visible.id)
  trackAnnouncementViewed({
    announcement_id: visible.id,
    client: 'desktop',
    surface: 'modal',
    trigger: viewed.size === 1 ? 'manual' : 'switch',
  })
}, { immediate: true })

function handleActionClick(item: AnnouncementContent) {
  trackAnnouncementActionClicked({ announcement_id: item.id, client: 'desktop', surface: 'modal' })
}
</script>

<template>
  <div
    data-testid="desktop-announcements-window"
    :class="[
      'h-100dvh w-100dvw flex flex-col overflow-hidden pt-11',
      'bg-white text-neutral-900 dark:bg-neutral-900 dark:text-neutral-100',
    ]"
  >
    <WindowTitleBar :title="t('stage.announcements.title')" icon="i-solar:document-text-outline" />
    <div :class="['relative min-h-0 flex flex-1 flex-col overflow-hidden']">
      <AnnouncementBoard
        v-model:selected-id="selectedId"
        :items="announcements"
        :unread-ids="unreadIds"
        surface="modal"
        @action-click="handleActionClick"
      />
    </div>
  </div>
</template>

<route lang="yaml">
meta:
  layout: plain
</route>
