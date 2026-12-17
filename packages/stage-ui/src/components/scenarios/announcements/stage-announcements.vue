<script setup lang="ts">
import type { AnnouncementClient, AnnouncementContent } from '../../../composables/announcements'

import { Badge, BasicButton, Button, IconButton, ResponsiveDialog } from '@proj-airi/ui'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import AnnouncementBoard from './announcement-board.vue'
import AnnouncementWatermark from './announcement-watermark.vue'

import { useAnnouncementReadState, useAnnouncements } from '../../../composables/announcements'
import { useAnalytics } from '../../../composables/use-analytics'
import { useAuthStore } from '../../../stores/auth'
import { useOnboardingStore } from '../../../stores/onboarding'
import { useStartupResourcesStore } from '../../../stores/startup-resources'

const props = withDefaults(defineProps<{
  /** Target client surface queried from Cloud. @default 'web' */
  client?: AnnouncementClient
  /** Optional SemVer client version forwarded to Cloud (`null` pauses until resolved). */
  clientVersion?: string | null
  /** Drawer mode opens a mobile bottom sheet. Modal mode opens a centered desktop dialog. @default 'modal' */
  presentation?: 'modal' | 'drawer'
  /** Hides the built-in trigger button when a parent menu owns opening the drawer or modal. @default false */
  hideTrigger?: boolean
  /** Displays a back button in the drawer header to return to the calling menu. @default false */
  showBack?: boolean
  /** Pauses automatic opening while a sibling menu or modal owns focus. @default false */
  suppressAutoOpen?: boolean
}>(), {
  client: 'web',
  presentation: 'modal',
  hideTrigger: false,
  showBack: false,
  suppressAutoOpen: false,
})

const emit = defineEmits<{
  /** The user asked to return to the menu that opened this drawer. */
  back: []
  /** The drawer close animation finished. A caller can open the next panel now. */
  afterClose: []
  /** Reports active count and unread flag so a host menu can render an entry without duplicating polling. */
  stateChange: [state: { count: number, hasUnread: boolean }]
}>()

const { locale, t } = useI18n()
const auth = useAuthStore()
const startup = useStartupResourcesStore()
const onboarding = useOnboardingStore()
const {
  trackAnnouncementViewed,
  trackAnnouncementActionClicked,
} = useAnalytics()
const { announcements } = useAnnouncements(() => props.client, locale, {
  clientVersion: () => props.clientVersion,
})
const { unreadAnnouncements, hasUnread, nextAutoOpenAnnouncement, markSeen, markAutoOpenDismissed } = useAnnouncementReadState(announcements, {
  signedIn: () => auth.isAuthenticated && auth.hasCredentials,
  accountId: () => auth.user?.id ?? '',
})
const open = defineModel<boolean>('open', { default: false })
const selectedId = ref('')
const unreadIds = computed(() => new Set(unreadAnnouncements.value.map(item => item.id)))
const autoOpenSuppressed = computed(() =>
  props.suppressAutoOpen
  || startup.covering
  || onboarding.showingSetup
  || onboarding.needsOnboarding,
)

const viewedInSession = new Set<string>()
let pendingOpenTrigger: 'auto' | 'manual' = 'manual'

watch([() => announcements.value.length, hasUnread], ([count, unread]) => {
  emit('stateChange', { count, hasUnread: unread })
}, { immediate: true })

watch(announcements, (items) => {
  if (items.length === 0) {
    open.value = false
    selectedId.value = ''
  }
})

watch([nextAutoOpenAnnouncement, autoOpenSuppressed], ([candidate, suppressed]) => {
  if (!candidate || suppressed || open.value)
    return
  pendingOpenTrigger = 'auto'
  selectedId.value = candidate.id
  open.value = true
}, { immediate: true })

watch([open, selectedId, announcements], ([isOpen, currentId, items], previous) => {
  const wasOpen = previous?.[0] ?? false
  if (isOpen) {
    const visible = items.find(item => item.id === currentId) ?? items[0]
    if (!visible)
      return
    let trigger: 'auto' | 'manual' | 'switch' = 'switch'
    if (!wasOpen) {
      viewedInSession.clear()
      trigger = pendingOpenTrigger
      pendingOpenTrigger = 'manual'
    }
    markSeen(visible.id)
    if (!viewedInSession.has(visible.id)) {
      viewedInSession.add(visible.id)
      trackAnnouncementViewed({
        announcement_id: visible.id,
        client: props.client,
        surface: props.presentation,
        trigger,
      })
    }
    return
  }
  if (wasOpen) {
    viewedInSession.clear()
    pendingOpenTrigger = 'manual'
    markAutoOpenDismissed(items.filter(item => item.autoOpen).map(item => item.id))
  }
}, { immediate: true })

function handleActionClick(item: AnnouncementContent) {
  trackAnnouncementActionClicked({
    announcement_id: item.id,
    client: props.client,
    surface: props.presentation,
  })
}

const modalSizeClass = computed(() => (
  announcements.value.length > 1
    ? 'h-[min(560px,calc(100dvh-4rem))] w-[min(860px,calc(100vw-3rem))]'
    : 'min-h-[min(340px,calc(100dvh-4rem))] max-h-[min(600px,calc(100dvh-4rem))] w-[min(580px,calc(100vw-3rem))]'
))
</script>

<template>
  <!-- Mobile Web: native BottomDrawer via ResponsiveDialog so the character stays visible above. -->
  <div
    v-if="announcements.length && presentation === 'drawer'"
    :class="hideTrigger ? undefined : ['pointer-events-auto inline-flex']"
  >
    <ResponsiveDialog
      v-model="open"
      presentation="drawer"
      :title="t('stage.announcements.title')"
      drawer-minimum-height="half"
      hide-title
      @after-close="emit('afterClose')"
    >
      <template v-if="!hideTrigger" #trigger>
        <BasicButton
          size="unset"
          data-testid="announcements-trigger"
          :aria-label="t('stage.announcements.open')"
          :title="t('stage.announcements.open')"
          :class="[
            'relative size-10 rounded-full shadow-sm backdrop-blur-md',
            'bg-neutral-50/80 text-neutral-700 hover:bg-neutral-100/90 hover:text-primary-600',
            'dark:bg-neutral-800/80 dark:text-neutral-200 dark:hover:bg-neutral-800 dark:hover:text-primary-300',
            'focus-visible:outline-2 focus-visible:outline-primary-500',
          ]"
        >
          <span aria-hidden="true" :class="['i-mingcute:announcement-line size-5']" />
          <Badge
            v-if="hasUnread"
            dot
            data-testid="announcements-unread-dot"
            :class="['pointer-events-none absolute right-2 top-2 ring-2 ring-white/90 dark:ring-neutral-900/90']"
          />
        </BasicButton>
      </template>
      <AnnouncementBoard
        v-model:selected-id="selectedId"
        :items="announcements"
        :unread-ids="unreadIds"
        surface="drawer"
        @action-click="handleActionClick"
      >
        <template v-if="showBack" #leading>
          <IconButton
            data-testid="announcements-back"
            :aria-label="t('stage.mobile-tools.menu')"
            :title="t('stage.mobile-tools.menu')"
            :class="[
              '-ml-1.5 size-8 rounded-full text-neutral-500',
              'hover:bg-neutral-200/70 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-white',
              'focus-visible:outline-2 focus-visible:outline-primary-400',
            ]"
            @click="emit('back')"
          >
            <span aria-hidden="true" :class="['i-mingcute:left-line size-5']" />
          </IconButton>
        </template>
      </AnnouncementBoard>
    </ResponsiveDialog>
  </div>

  <!-- Desktop Web: airy ResponsiveDialog, with an optional floating trigger when no parent menu owns it. -->
  <template v-else-if="announcements.length">
    <Teleport v-if="!hideTrigger" to="body">
      <div :class="['pointer-events-auto fixed bottom-10 left-6 z-50']">
        <Button
          shape="circle"
          color="neutral"
          variant="secondary"
          size="unset"
          data-testid="announcements-trigger"
          :aria-label="t('stage.announcements.open')"
          :title="t('stage.announcements.open')"
          :class="[
            'relative size-11 shadow-sm backdrop-blur-md',
            'bg-neutral-50/80 text-neutral-700 hover:bg-neutral-100/90 hover:text-primary-600',
            'dark:bg-neutral-800/80 dark:text-neutral-200 dark:hover:bg-neutral-800 dark:hover:text-primary-300',
          ]"
          @click="open = true"
        >
          <span aria-hidden="true" :class="['i-mingcute:announcement-line size-5']" />
          <Badge
            v-if="hasUnread"
            dot
            data-testid="announcements-unread-dot"
            :class="['pointer-events-none absolute right-2 top-2 ring-2 ring-white/90 dark:ring-neutral-900/90']"
          />
        </Button>
      </div>
    </Teleport>

    <ResponsiveDialog
      v-model="open"
      presentation="dialog"
      :title="t('stage.announcements.title')"
      size="unset"
      surface="airy"
      :padding="false"
      content-test-id="announcements-modal"
      :content-class="modalSizeClass"
    >
      <!-- Oversized faded watermark icon anchored in the bottom-left corner, matching AIRI's card motif. -->
      <AnnouncementWatermark side="start" />

      <header :class="['relative z-1 flex shrink-0 items-center justify-between gap-4 px-4 pt-3.5 pb-2']">
        <span :class="['pl-2.5 font-sans-rounded text-base font-semibold tracking-tight text-neutral-900 dark:text-neutral-50']">
          {{ t('stage.announcements.title') }}
        </span>
        <IconButton
          :aria-label="t('stage.announcements.close')"
          :title="t('stage.announcements.close')"
          :class="[
            'size-7 rounded-full text-neutral-500',
            'hover:bg-neutral-200/70 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-white',
            'focus-visible:outline-2 focus-visible:outline-primary-400',
          ]"
          @click="open = false"
        >
          <span aria-hidden="true" :class="['i-mingcute:close-line size-4']" />
        </IconButton>
      </header>

      <div :class="['relative z-1 min-h-0 flex flex-1 flex-col overflow-hidden']">
        <AnnouncementBoard
          v-model:selected-id="selectedId"
          :items="announcements"
          :unread-ids="unreadIds"
          surface="modal"
          @action-click="handleActionClick"
        />
      </div>
    </ResponsiveDialog>
  </template>
</template>
