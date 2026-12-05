<script setup lang="ts">
import type { AnnouncementClient } from '../../../composables/announcements'

import { BasicButton, BottomDrawer, IconButton } from '@proj-airi/ui'
import { PopoverClose, PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui'
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import AnnouncementCarousel from './announcement-carousel.vue'

import { useAnnouncementReadState, useAnnouncements } from '../../../composables/announcements'
import { useAuthStore } from '../../../stores/auth'

const props = withDefaults(defineProps<{
  /** Target client surface queried from Cloud. @default 'web' */
  client?: AnnouncementClient
  /** Drawer mode opens a mobile bottom sheet from a header trigger. Popover mode floats over the desktop stage. @default 'popover' */
  presentation?: 'popover' | 'drawer'
}>(), { client: 'web', presentation: 'popover' })

const { locale, t } = useI18n()
const auth = useAuthStore()
const { announcements } = useAnnouncements(() => props.client, locale)
const { hasUnread, nextAutoOpenAnnouncement, markSeen, markAutoOpenDismissed } = useAnnouncementReadState(announcements, {
  signedIn: () => auth.isAuthenticated && auth.hasCredentials,
  accountId: () => auth.user?.id ?? '',
})
const open = defineModel<boolean>('open', { default: false })
const selectedId = ref('')
// Keep a keyboard-opened reading session paused, including focus on the close button.
const keyboardOpened = ref(false)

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
      <AnnouncementCarousel
        v-model:selected-id="selectedId"
        :items="announcements"
        surface="drawer"
      />
    </BottomDrawer>
  </div>

  <!-- Desktop Web: translucent frosted glass bell and floating popover over the stage. -->
  <Teleport v-else-if="announcements.length" to="body">
    <div :class="['pointer-events-auto fixed bottom-10 left-6 z-50']">
      <PopoverRoot v-model:open="open">
        <PopoverTrigger as-child @click="keyboardOpened = $event.detail === 0">
          <BasicButton
            size="unset"
            data-testid="announcements-trigger"
            :aria-label="t('stage.announcements.open')"
            :title="t('stage.announcements.open')"
            :class="[
              'announcement-trigger relative size-11 rounded-full shadow-sm backdrop-blur-xl',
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
        </PopoverTrigger>
        <PopoverPortal>
          <PopoverContent
            side="top"
            align="start"
            :side-offset="12"
            :aria-label="t('stage.announcements.title')"
            :class="[
              'announcement-island relative z-60 w-108 max-w-[calc(100vw-3rem)] rounded-[28px] outline-none',
              'bg-white/72 shadow-[0_12px_40px_rgba(15,23,42,0.08)] ring-1 ring-white/70 backdrop-blur-2xl',
              'dark:bg-neutral-900/72 dark:shadow-[0_12px_40px_rgba(0,0,0,0.45)] dark:ring-white/10',
            ]"
          >
            <PopoverClose as-child>
              <IconButton
                :aria-label="t('stage.announcements.close')"
                :title="t('stage.announcements.close')"
                :class="[
                  'announcement-close absolute right-3 top-3 z-30 size-8 rounded-full backdrop-blur-md',
                  'bg-white/70 text-neutral-500 hover:bg-white/95 hover:text-neutral-900',
                  'dark:bg-neutral-900/75 dark:text-neutral-400 dark:hover:bg-neutral-800/95 dark:hover:text-white',
                  'focus-visible:outline-2 focus-visible:outline-primary-500',
                ]"
              >
                <span aria-hidden="true" :class="['i-solar:close-circle-linear size-5']" />
              </IconButton>
            </PopoverClose>
            <div :class="['announcement-content max-h-[var(--reka-popover-content-available-height)] overflow-y-auto rounded-[28px]']">
              <AnnouncementCarousel
                v-model:selected-id="selectedId"
                :items="announcements"
                surface="floating"
                :paused="keyboardOpened"
              />
            </div>
          </PopoverContent>
        </PopoverPortal>
      </PopoverRoot>
    </div>
  </Teleport>
</template>

<style>
.announcement-trigger {
  opacity: 1;
  transition: opacity 100ms ease 180ms;
}

.announcement-trigger[data-state='open'] {
  opacity: 0;
  transition-delay: 0ms;
}

/* Reka places scoped attributes on its positioning wrapper. Component-owned
   classes target the portaled card itself. Reka owns presence and the exit
   animation. Its anchor dimensions map the collapsed clip to the bell without scaling card content. */
.announcement-island {
  --island-shift: calc(var(--reka-popover-trigger-height) + 12px);
  --island-top: calc(100% - var(--reka-popover-trigger-height));
  --island-bottom: 0px;
  --island-left: 0px;
  --island-right: calc(100% - var(--reka-popover-trigger-width));
}

.announcement-island[data-state='open'] {
  animation: announcement-expand 440ms cubic-bezier(0.22, 1, 0.36, 1) backwards;
}

.announcement-island[data-state='closed'] {
  pointer-events: none;
  animation: announcement-collapse 260ms cubic-bezier(0.4, 0, 0.8, 0.2) forwards;
}

.announcement-island[data-state='open'] .announcement-content,
.announcement-island[data-state='open'] .announcement-close {
  animation: announcement-reveal 280ms ease-out 100ms backwards;
}

.announcement-island[data-state='closed'] .announcement-content,
.announcement-island[data-state='closed'] .announcement-close {
  animation: announcement-reveal 120ms ease-in reverse forwards;
}

@keyframes announcement-expand {
  from {
    clip-path: inset(var(--island-top) var(--island-right) var(--island-bottom) var(--island-left) round calc(var(--reka-popover-trigger-height) / 2));
    transform: translateY(var(--island-shift));
  }
  to {
    clip-path: inset(0 round 28px);
    transform: translateY(0);
  }
}

@keyframes announcement-collapse {
  from {
    clip-path: inset(0 round 28px);
    transform: translateY(0);
  }
  to {
    clip-path: inset(var(--island-top) var(--island-right) var(--island-bottom) var(--island-left) round calc(var(--reka-popover-trigger-height) / 2));
    transform: translateY(var(--island-shift));
  }
}

@keyframes announcement-reveal {
  from { opacity: 0; filter: blur(4px); }
  to { opacity: 1; filter: blur(0); }
}

@media (prefers-reduced-motion: reduce) {
  .announcement-trigger { transition: none; }
  .announcement-island[data-state],
  .announcement-island[data-state] .announcement-content,
  .announcement-island[data-state] .announcement-close {
    animation: none;
  }
}
</style>
