<script setup lang="ts">
import type { AnnouncementContent } from '@proj-airi/stage-ui/composables/announcements'

import { useElectronEventaContext } from '@proj-airi/electron-vueuse'
import { AnnouncementBoard } from '@proj-airi/stage-ui/components'
import { useAnalytics } from '@proj-airi/stage-ui/composables/use-analytics'
import { onScopeDispose, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import WindowTitleBar from '../components/Window/TitleBar.vue'
import ChatPageShell from './components/chat-page-shell.vue'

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
  <!--
    Laid out as the chat window: the title bar and the list stand on the window glass, and the reading pane, or a state
    while there is nothing to read, is one solid card 6px inside the frame.
  -->
  <div data-testid="desktop-announcements-window" :class="['h-100dvh w-100dvw text-neutral-900 dark:text-neutral-100']">
    <ChatPageShell>
      <WindowTitleBar
        transparent
        :title="t('stage.announcements.title')"
        icon="i-solar:document-text-outline"
      />
      <div :class="['h-full min-h-0 flex flex-col']">
        <AnnouncementBoard
          v-model:selected-id="selectedId"
          :items="announcements"
          :unread-ids="unreadIds"
          :loading="loading"
          :failed="failed"
          surface="window"
          @action-click="handleActionClick"
          @retry="refresh()"
        />
      </div>
    </ChatPageShell>
  </div>
</template>

<route lang="yaml">
meta:
  layout: plain
</route>
