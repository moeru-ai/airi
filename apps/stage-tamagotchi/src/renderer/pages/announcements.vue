<script setup lang="ts">
import type { AnnouncementContent } from '@proj-airi/stage-ui/composables/announcements'

import { useElectronEventaContext } from '@proj-airi/electron-vueuse'
import { AnnouncementBoard } from '@proj-airi/stage-ui/components'
import { useAnalytics } from '@proj-airi/stage-ui/composables/use-analytics'
import { GhostButton } from '@proj-airi/ui'
import { onScopeDispose, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import WindowTitleBar from '../components/Window/TitleBar.vue'

import { electronAnnouncementsSelect } from '../../shared/eventa'
import { useDesktopAnnouncements } from '../composables/use-desktop-announcements'

/**
 * The announcements window of the desktop app. The user opens it from the app menu of the Controls Island. An
 * operator can also mark an urgent announcement to open it by itself, and then the window selects that announcement.
 * An announcement counts as read when it shows here.
 */
const { t } = useI18n()
const { trackAnnouncementViewed, trackAnnouncementActionClicked } = useAnalytics()
const { announcements, unreadIds, loading, failed, refresh, markSeen } = useDesktopAnnouncements()
const selectedId = ref('')
const viewed = new Set<string>()

// The main process names the announcement to select: in the URL when it creates the window, by event when it is open.
// The board falls back to the first item while the list loads, so the wish waits here until the item arrives.
const requestedId = ref(new URLSearchParams(window.location.search).get('announcement') ?? '')
let requestedTrigger: 'auto' | undefined = requestedId.value ? 'auto' : undefined
const stopSelect = useElectronEventaContext().value.on(electronAnnouncementsSelect, (event) => {
  const id = event?.body?.announcementId
  if (!id)
    return
  requestedId.value = id
  requestedTrigger = 'auto'
})
onScopeDispose(stopSelect)

watch([requestedId, announcements], ([id, items]) => {
  if (id && items.some(item => item.id === id)) {
    selectedId.value = id
    requestedId.value = ''
  }
}, { immediate: true })

watch([selectedId, announcements], ([id, items]) => {
  const visible = items.find(item => item.id === id) ?? items[0]
  if (!visible)
    return
  markSeen(visible.id)
  if (viewed.has(visible.id))
    return
  viewed.add(visible.id)
  const trigger = requestedTrigger ?? (viewed.size === 1 ? 'manual' : 'switch')
  requestedTrigger = undefined
  trackAnnouncementViewed({ announcement_id: visible.id, client: 'desktop', surface: 'modal', trigger })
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
        v-if="announcements.length"
        v-model:selected-id="selectedId"
        :items="announcements"
        :unread-ids="unreadIds"
        surface="modal"
        @action-click="handleActionClick"
      />
      <div
        v-else-if="loading"
        role="status"
        data-testid="desktop-announcements-loading"
        :class="['flex flex-1 flex-col items-center justify-center gap-3 text-sm text-neutral-500 dark:text-neutral-400']"
      >
        <span aria-hidden="true" :class="['i-svg-spinners:ring-resize size-6 text-primary-500']" />
        {{ t('stage.announcements.loading') }}
      </div>
      <div
        v-else-if="failed"
        data-testid="desktop-announcements-error"
        :class="['flex flex-1 flex-col items-center justify-center gap-3 text-sm text-neutral-500 dark:text-neutral-400']"
      >
        <span aria-hidden="true" :class="['i-solar:cloud-cross-linear size-8']" />
        {{ t('stage.announcements.error') }}
        <GhostButton size="sm" :label="t('stage.announcements.retry')" @click="refresh()" />
      </div>
      <div
        v-else
        data-testid="desktop-announcements-empty"
        :class="['flex flex-1 flex-col items-center justify-center gap-3 text-sm text-neutral-500 dark:text-neutral-400']"
      >
        <span aria-hidden="true" :class="['i-solar:document-text-outline size-8']" />
        {{ t('stage.announcements.empty') }}
      </div>
    </div>
  </div>
</template>

<route lang="yaml">
meta:
  layout: plain
</route>
