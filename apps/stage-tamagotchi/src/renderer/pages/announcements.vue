<script setup lang="ts">
import type { AnnouncementContent } from '@proj-airi/stage-ui/composables/announcements'

import { useElectronEventaContext } from '@proj-airi/electron-vueuse'
import { isElectronWindow } from '@proj-airi/stage-shared'
import { AnnouncementBoard } from '@proj-airi/stage-ui/components'
import { useAnalytics } from '@proj-airi/stage-ui/composables/use-analytics'
import { GhostButton } from '@proj-airi/ui'
import { onScopeDispose, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import WindowTitleBar from '../components/Window/TitleBar.vue'
import ChatPageShell from './chat-page-shell.vue'

import { electronAnnouncementsSelect } from '../../shared/eventa'
import { useDesktopAnnouncements } from '../composables/use-desktop-announcements'

/**
 * The announcements window of the desktop app. The user opens it from the app menu of the Controls Island. An
 * operator can also mark an urgent announcement to open it by itself, and then the window selects that announcement.
 * An announcement counts as read when it shows here.
 */
const { t } = useI18n()
const hasNativeControls = isElectronWindow(window) && window.platform === 'darwin'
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
        :class="{ 'pl-20!': hasNativeControls }"
        icon="i-solar:document-text-outline"
      />
      <div :class="['h-full min-h-0 flex flex-col']">
        <AnnouncementBoard
          v-if="announcements.length"
          v-model:selected-id="selectedId"
          :items="announcements"
          :unread-ids="unreadIds"
          surface="window"
          @action-click="handleActionClick"
        />
        <div
          v-else
          :class="['mx-1.5 mb-1.5 min-h-0 flex flex-1 flex-col items-center justify-center gap-3 rounded-lg shadow-sm', 'bg-white text-sm text-neutral-500 dark:bg-neutral-900 dark:text-neutral-400']"
        >
          <template v-if="loading">
            <span role="status" data-testid="desktop-announcements-loading" :class="['flex flex-col items-center gap-3']">
              <span aria-hidden="true" :class="['i-svg-spinners:ring-resize size-6 text-primary-500']" />
              {{ t('stage.announcements.loading') }}
            </span>
          </template>
          <template v-else-if="failed">
            <span data-testid="desktop-announcements-error" :class="['flex flex-col items-center gap-3']">
              <span aria-hidden="true" :class="['i-solar:cloud-cross-linear size-8']" />
              {{ t('stage.announcements.error') }}
              <GhostButton size="sm" :label="t('stage.announcements.retry')" @click="refresh()" />
            </span>
          </template>
          <template v-else>
            <span data-testid="desktop-announcements-empty" :class="['flex flex-col items-center gap-3']">
              <span aria-hidden="true" :class="['i-solar:document-text-outline size-8']" />
              {{ t('stage.announcements.empty') }}
            </span>
          </template>
        </div>
      </div>
    </ChatPageShell>
  </div>
</template>

<route lang="yaml">
meta:
  layout: plain
</route>
