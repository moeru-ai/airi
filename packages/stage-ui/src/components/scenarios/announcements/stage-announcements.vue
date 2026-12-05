<script setup lang="ts">
import type { AnnouncementClient } from '../../../composables/announcements'

import { BasicButton, BottomDrawer, IconButton } from '@proj-airi/ui'
import { DialogClose, DialogContent, DialogOverlay, DialogPortal, DialogRoot, DialogTitle, DialogTrigger } from 'reka-ui'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import AnnouncementBoard from './announcement-board.vue'

import { useAnnouncementReadState, useAnnouncements } from '../../../composables/announcements'
import { useAuthStore } from '../../../stores/auth'

const props = withDefaults(defineProps<{
  /** Target client surface queried from Cloud. @default 'web' */
  client?: AnnouncementClient
  /** Drawer mode opens a mobile bottom sheet from a header trigger. Modal mode opens a centered desktop dialog. @default 'modal' */
  presentation?: 'modal' | 'drawer'
}>(), { client: 'web', presentation: 'modal' })

const { locale, t } = useI18n()
const auth = useAuthStore()
const { announcements } = useAnnouncements(() => props.client, locale)
const { unreadAnnouncements, hasUnread, nextAutoOpenAnnouncement, markSeen, markAutoOpenDismissed } = useAnnouncementReadState(announcements, {
  signedIn: () => auth.isAuthenticated && auth.hasCredentials,
  accountId: () => auth.user?.id ?? '',
})
const open = defineModel<boolean>('open', { default: false })
const selectedId = ref('')
const unreadIds = computed(() => new Set(unreadAnnouncements.value.map(item => item.id)))

watch(announcements, (items) => {
  if (items.length === 0) {
    open.value = false
    selectedId.value = ''
  }
})

watch(nextAutoOpenAnnouncement, (candidate) => {
  if (!candidate || open.value)
    return
  selectedId.value = candidate.id
  open.value = true
}, { immediate: true })

watch([open, selectedId, announcements], ([isOpen, currentId, items], previous) => {
  const wasOpen = previous?.[0] ?? false
  if (isOpen) {
    const visible = items.find(item => item.id === currentId) ?? items[0]
    if (visible)
      markSeen(visible.id)
    return
  }
  if (wasOpen) {
    markAutoOpenDismissed(items.filter(item => item.autoOpen).map(item => item.id))
  }
}, { immediate: true })
</script>

<template>
  <!-- Mobile Web: header bell trigger + native BottomDrawer so the character stays visible above. -->
  <div v-if="announcements.length && presentation === 'drawer'" :class="['pointer-events-auto inline-flex']">
    <BottomDrawer v-model="open" :title="t('stage.announcements.title')" hide-title>
      <template #trigger>
        <BasicButton
          size="unset"
          data-testid="announcements-trigger"
          :aria-label="t('stage.announcements.open')"
          :title="t('stage.announcements.open')"
          :class="[
            'relative size-11 shrink-0 rounded-full backdrop-blur-md',
            'bg-neutral-50/70 text-neutral-600 dark:bg-neutral-900/70 dark:text-neutral-300',
            'focus-visible:outline-2 focus-visible:outline-primary-500',
          ]"
        >
          <span aria-hidden="true" :class="['i-solar:bell-outline size-6']" />
          <span
            v-if="hasUnread"
            data-testid="announcements-unread-dot"
            aria-hidden="true"
            :class="['absolute right-2.5 top-2.5 size-2 rounded-full bg-primary-500 ring-2 ring-white/90 dark:bg-primary-400 dark:ring-neutral-900/90']"
          />
        </BasicButton>
      </template>
      <AnnouncementBoard
        v-model:selected-id="selectedId"
        :items="announcements"
        :unread-ids="unreadIds"
        surface="drawer"
      />
    </BottomDrawer>
  </div>

  <!-- Desktop Web: translucent frosted-glass bell trigger and centered announcement dialog. -->
  <Teleport v-else-if="announcements.length" to="body">
    <div :class="['pointer-events-auto fixed bottom-10 left-6 z-50']">
      <DialogRoot v-model:open="open">
        <DialogTrigger as-child>
          <BasicButton
            size="unset"
            data-testid="announcements-trigger"
            :aria-label="t('stage.announcements.open')"
            :title="t('stage.announcements.open')"
            :class="[
              'relative size-11 rounded-full shadow-sm backdrop-blur-xl',
              'bg-white/75 text-neutral-700 hover:bg-white/90',
              'dark:bg-neutral-900/75 dark:text-neutral-200 dark:hover:bg-neutral-900/90',
              'ring-1 ring-white/60 dark:ring-white/10',
              'focus-visible:outline-2 focus-visible:outline-primary-500',
            ]"
          >
            <span aria-hidden="true" :class="['i-solar:bell-outline size-5']" />
            <span
              v-if="hasUnread"
              data-testid="announcements-unread-dot"
              aria-hidden="true"
              :class="['absolute right-2.5 top-2.5 size-2 rounded-full bg-primary-500 ring-2 ring-white/90 dark:bg-primary-400 dark:ring-neutral-900/90']"
            />
          </BasicButton>
        </DialogTrigger>
        <DialogPortal>
          <DialogOverlay
            :class="[
              'fixed inset-0 z-[9999] bg-black/40 backdrop-blur-sm',
              'data-[state=closed]:animate-fadeOut data-[state=open]:animate-fadeIn motion-reduce:animate-none',
            ]"
          />
          <DialogContent
            data-testid="announcements-modal"
            :aria-describedby="undefined"
            :class="[
              'fixed left-1/2 top-1/2 z-[9999] -translate-x-1/2 -translate-y-1/2',
              'flex flex-col overflow-hidden rounded-[24px] outline-none',
              announcements.length > 1
                ? 'h-[min(560px,calc(100dvh-4rem))] w-[min(860px,calc(100vw-3rem))]'
                : 'max-h-[min(600px,calc(100dvh-4rem))] w-[min(580px,calc(100vw-3rem))]',
              'bg-white/88 text-neutral-900 shadow-[0_24px_64px_rgba(15,23,42,0.16)] ring-1 ring-white/75 backdrop-blur-2xl',
              'dark:bg-neutral-900/86 dark:text-neutral-100 dark:shadow-[0_24px_64px_rgba(0,0,0,0.55)] dark:ring-white/10',
              'data-[state=closed]:animate-contentHide data-[state=open]:animate-contentShow motion-reduce:animate-none',
            ]"
          >
            <div
              aria-hidden="true"
              :class="[
                'pointer-events-none absolute inset-0',
                'bg-gradient-to-br from-primary-300/14 via-transparent to-transparent',
                'dark:from-primary-500/12',
              ]"
            />
            <header
              :class="[
                'relative z-1 flex shrink-0 items-center justify-between gap-4 px-6 py-4',
                'bg-neutral-950/[0.025] dark:bg-white/[0.03]',
              ]"
            >
              <div :class="['flex items-center gap-2.5']">
                <span aria-hidden="true" :class="['i-solar:bell-outline size-5 text-primary-500 dark:text-primary-400']" />
                <DialogTitle :class="['text-base font-semibold tracking-tight text-neutral-900 dark:text-neutral-50']">
                  {{ t('stage.announcements.title') }}
                </DialogTitle>
              </div>
              <DialogClose as-child>
                <IconButton
                  :aria-label="t('stage.announcements.close')"
                  :title="t('stage.announcements.close')"
                  :class="[
                    'size-8 rounded-full',
                    'bg-neutral-900/5 text-neutral-500 hover:bg-neutral-900/10 hover:text-neutral-900',
                    'dark:bg-white/8 dark:text-neutral-400 dark:hover:bg-white/14 dark:hover:text-white',
                    'focus-visible:outline-2 focus-visible:outline-primary-500',
                  ]"
                >
                  <span aria-hidden="true" :class="['i-solar:close-circle-linear size-5']" />
                </IconButton>
              </DialogClose>
            </header>
            <div :class="['relative z-1 min-h-0 flex flex-1 flex-col overflow-hidden']">
              <AnnouncementBoard
                v-model:selected-id="selectedId"
                :items="announcements"
                :unread-ids="unreadIds"
                surface="modal"
              />
            </div>
          </DialogContent>
        </DialogPortal>
      </DialogRoot>
    </div>
  </Teleport>
</template>
