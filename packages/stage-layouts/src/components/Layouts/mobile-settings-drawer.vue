<script setup lang="ts">
import type { AnnouncementClient } from '@proj-airi/stage-ui/composables/announcements'

import { InboxDrawer, StageAnnouncements } from '@proj-airi/stage-ui/components'
import { DailyCheckInDialog } from '@proj-airi/stage-ui/components/scenarios/flux'
import { useFluxStatus } from '@proj-airi/stage-ui/composables/use-flux-status'
import { AIRI_FLUX_URL } from '@proj-airi/stage-ui/constants/public-links'
import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { useCheckInStore } from '@proj-airi/stage-ui/stores/checkin'
import { useInboxStore } from '@proj-airi/stage-ui/stores/inbox'
import { useSpeechOutputControlStore } from '@proj-airi/stage-ui/stores/speech-output-control'
import { Avatar, Badge, BasicButton, BottomDrawer, GhostButton, RoundRange, SelectTab, useTheme } from '@proj-airi/ui'
import { useEventListener } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink, useRouter } from 'vue-router'

import ActionAbout from './InteractiveArea/Actions/About.vue'

import { BackgroundDialogPicker } from '../Backgrounds'

const props = defineProps<{
  viewControlsAvailable: boolean
  /** Enables Cloud announcements inside the mobile menu when the host turns the rollout flag on. */
  announcementsClient?: AnnouncementClient
  /** Optional SemVer client version forwarded to Cloud (`null` pauses until resolved). */
  announcementsClientVersion?: string | null
}>()
const emit = defineEmits<{
  openViewControls: []
}>()
const characterVoiceEnabled = defineModel<boolean>('characterVoiceEnabled', { required: true })
const { t } = useI18n()
const { themeMode } = useTheme()
const authStore = useAuthStore()
const { isAuthenticated, user } = storeToRefs(authStore)
const router = useRouter()
const speechOutputControl = useSpeechOutputControlStore()
const { speechVolume } = storeToRefs(speechOutputControl)
const backgroundDialogOpen = shallowRef(false)
const settingsOpen = shallowRef(false)
const aboutOpen = shallowRef(false)
const keyboardNavigation = shallowRef(false)
const { unread } = storeToRefs(useInboxStore())
const checkInStore = useCheckInStore()
const {
  menuEnabled: checkInEnabled,
  menuClaimedToday: checkInClaimedToday,
  menuCurrentStreak: checkInStreak,
} = storeToRefs(checkInStore)
// The phone stage keeps its top row for the stage. Flux stays one level down, under the account.
const { visible: fluxVisible, subscribed: fluxSubscribed, valueLabel: fluxValue, checkInDeltaLabel: fluxDelta } = useFluxStatus()
const notificationsOpen = shallowRef(false)
/** The Notifications drawer asked to return here. The menu reopens after that drawer closes. */
const returnToMenu = shallowRef(false)
const checkInOpen = shallowRef(false)
const checkInOpenedFromMenu = shallowRef(false)
const returnToMenuFromCheckIn = shallowRef(false)
const announcementsOpen = shallowRef(false)
const announcementsOpenedFromMenu = shallowRef(false)
const announcementsCount = shallowRef(0)
const announcementsHasUnread = shallowRef(false)
const returnToMenuFromAnnouncements = shallowRef(false)
const hasAnnouncements = computed(() => Boolean(props.announcementsClient) && announcementsCount.value > 0)
const hasUnreadAnnouncements = computed(() => Boolean(props.announcementsClient) && announcementsHasUnread.value)
const hasMenuUnread = computed(() => (isAuthenticated.value && unread.value > 0) || hasUnreadAnnouncements.value)

watch(() => props.announcementsClient, (client) => {
  if (client)
    return
  announcementsCount.value = 0
  announcementsHasUnread.value = false
  announcementsOpen.value = false
  announcementsOpenedFromMenu.value = false
  returnToMenuFromAnnouncements.value = false
})
const menuLabel = computed(() => isAuthenticated.value && unread.value > 0
  ? t('stage.mobile-tools.menu-unread', { count: unread.value })
  : t('stage.mobile-tools.menu'))

useEventListener('keydown', (event) => {
  if (event.key === 'Tab')
    keyboardNavigation.value = true
}, { capture: true })
useEventListener('pointerdown', () => {
  keyboardNavigation.value = false
}, { capture: true })

watch([isAuthenticated, settingsOpen], ([signedIn, opened]) => {
  if (signedIn || opened)
    void checkInStore.ensureStatusLoaded()
}, { immediate: true })

// Finish closing settings before opening a sibling modal, so focus and scroll locks have one owner.
const nextPanel = shallowRef<'background' | 'about' | 'account' | 'view' | 'notifications' | 'announcements' | 'checkin'>()
const suppressAnnouncementAutoOpen = computed(() =>
  settingsOpen.value
  || Boolean(nextPanel.value)
  || notificationsOpen.value
  || checkInOpen.value
  || backgroundDialogOpen.value
  || aboutOpen.value,
)

function openPanel(panel: 'background' | 'about' | 'account' | 'view' | 'notifications' | 'announcements' | 'checkin') {
  nextPanel.value = panel
  settingsOpen.value = false
}

function focusDrawer(event: Event) {
  event.preventDefault()
  if (event.target instanceof HTMLElement)
    event.target.focus({ preventScroll: true })
}

function finishSettingsClose() {
  if (nextPanel.value === 'background') {
    backgroundDialogOpen.value = true
  }
  else if (nextPanel.value === 'about') {
    aboutOpen.value = true
  }
  else if (nextPanel.value === 'account') {
    if (isAuthenticated.value)
      void router.push('/settings/account')
    else
      authStore.needsLogin = true
  }
  else if (nextPanel.value === 'view') {
    emit('openViewControls')
  }
  else if (nextPanel.value === 'notifications') {
    notificationsOpen.value = true
  }
  else if (nextPanel.value === 'announcements') {
    announcementsOpenedFromMenu.value = true
    announcementsOpen.value = true
  }
  else if (nextPanel.value === 'checkin') {
    checkInOpenedFromMenu.value = true
    checkInOpen.value = true
  }
  nextPanel.value = undefined
}

function backToMenu() {
  returnToMenu.value = true
  notificationsOpen.value = false
}

function finishNotificationsClose() {
  if (!returnToMenu.value)
    return
  returnToMenu.value = false
  settingsOpen.value = true
}

function backToMenuFromAnnouncements() {
  returnToMenuFromAnnouncements.value = true
  announcementsOpen.value = false
}

function finishAnnouncementsClose() {
  announcementsOpenedFromMenu.value = false
  if (!returnToMenuFromAnnouncements.value)
    return
  returnToMenuFromAnnouncements.value = false
  settingsOpen.value = true
}

function backToMenuFromCheckIn() {
  returnToMenuFromCheckIn.value = true
  checkInOpen.value = false
}

function finishCheckInClose() {
  checkInOpenedFromMenu.value = false
  if (!returnToMenuFromCheckIn.value)
    return
  returnToMenuFromCheckIn.value = false
  settingsOpen.value = true
}

function handleAnnouncementsState(state: { count: number, hasUnread: boolean }) {
  announcementsCount.value = state.count
  announcementsHasUnread.value = state.hasUnread
}

const characterVoiceVolume = computed({
  get: () => Math.round(speechVolume.value * 100),
  // The store couples zero volume with mute and restores the voice above 0.
  set: percent => speechOutputControl.setSpeechVolume(percent / 100),
})

const characterVoiceIcon = computed(() => {
  if (!characterVoiceEnabled.value || speechVolume.value === 0)
    return 'i-solar:volume-cross-outline'
  if (speechVolume.value < 0.5)
    return 'i-solar:volume-small-outline'
  return 'i-solar:volume-loud-outline'
})
</script>

<template>
  <BottomDrawer
    v-model="settingsOpen"
    :title="t('stage.mobile-tools.title')"
    hide-title
    @open-auto-focus="focusDrawer"
    @after-close="finishSettingsClose"
    @close-auto-focus="event => { if (nextPanel) event.preventDefault() }"
  >
    <template #trigger>
      <BasicButton
        size="unset"
        :aria-label="menuLabel"
        :title="t('stage.mobile-tools.menu')"
        data-testid="mobile-settings-button"
        :class="[
          'pointer-events-auto relative size-11 rounded-full backdrop-blur-md',
          'bg-neutral-50/70 text-neutral-600 dark:bg-neutral-900/70 dark:text-neutral-300',
          'focus-visible:outline-2 focus-visible:outline-primary-500',
        ]"
      >
        <span aria-hidden="true" :class="['i-solar:hamburger-menu-outline size-6']" />
        <!-- Unread Notifications and Announcements are in this menu. A fixed-size dot keeps the button stable. -->
        <Badge
          v-if="hasMenuUnread"
          dot
          data-testid="mobile-menu-notifications-dot"
          :class="['pointer-events-none absolute right-1.5 top-1.5 ring-2 ring-neutral-50 dark:ring-neutral-900']"
        />
      </BasicButton>
    </template>
    <div :class="['mobile-settings-actions select-none', keyboardNavigation && 'keyboard-navigation']">
      <div :class="['mb-4 overflow-hidden rounded-2xl bg-white dark:bg-neutral-800/60']">
        <GhostButton
          block size="unset"
          :class="[
            'mobile-tool-row min-h-16 rounded-none px-4 py-3',
            '[&_.basic-button-content]:w-full [&_.basic-button-content]:gap-3 [&_[aria-hidden]]:shrink-0',
          ]"
          @click="openPanel('account')"
        >
          <Avatar
            :src="isAuthenticated ? user?.image : null"
            :seed="isAuthenticated ? user?.id : null"
            :class="[
              'size-12 shrink-0 rounded-full',
              isAuthenticated ? 'bg-neutral-200 text-neutral-500 dark:bg-neutral-700' : 'bg-primary-500/10 text-primary-500',
            ]"
          >
            <template v-if="!isAuthenticated" #fallback>
              <span :class="['i-solar:user-rounded-outline size-6']" />
            </template>
          </Avatar>
          <span :class="['min-w-0 flex-1 text-left']">
            <span :class="['block truncate text-base font-semibold']">{{ isAuthenticated ? user?.name : t('stage.mobile-tools.sign-in') }}</span>
            <span :class="['block text-xs text-neutral-500 dark:text-neutral-400']">{{ t('stage.mobile-tools.account-description') }}</span>
          </span>
          <span aria-hidden="true" :class="['i-solar:alt-arrow-right-outline size-4 shrink-0 text-neutral-400']" />
        </GhostButton>
        <template v-if="isAuthenticated">
          <div :class="['mx-4 border-t border-neutral-100 dark:border-neutral-700/50']" />
          <GhostButton
            block size="unset"
            data-testid="mobile-notifications-row"
            :aria-label="unread > 0 ? t('stage.notifications.open-unread', { count: unread }) : t('stage.notifications.open')"
            :class="['mobile-tool-row min-h-13 rounded-none px-4 py-3']"
            @click="openPanel('notifications')"
          >
            <span aria-hidden="true" :class="['i-solar:bell-outline size-5 shrink-0 text-neutral-400']" />
            <span :class="['flex-1 text-left text-sm']">{{ t('stage.notifications.title') }}</span>
            <Badge :count="unread" />
            <span aria-hidden="true" :class="['i-solar:alt-arrow-right-outline size-4 text-neutral-400']" />
          </GhostButton>
        </template>
        <template v-if="hasAnnouncements">
          <div :class="['mx-4 border-t border-neutral-100 dark:border-neutral-700/50']" />
          <GhostButton
            block size="unset"
            data-testid="mobile-announcements-row"
            :aria-label="t('stage.announcements.open')"
            :class="['mobile-tool-row min-h-13 rounded-none px-4 py-3']"
            @click="openPanel('announcements')"
          >
            <span aria-hidden="true" :class="['i-solar:document-text-outline size-5 shrink-0 text-neutral-400']" />
            <span :class="['flex-1 text-left text-sm']">{{ t('stage.announcements.title') }}</span>
            <Badge v-if="hasUnreadAnnouncements" dot data-testid="mobile-announcements-unread-dot" />
            <span aria-hidden="true" :class="['i-solar:alt-arrow-right-outline size-4 text-neutral-400']" />
          </GhostButton>
        </template>
        <template v-if="checkInEnabled">
          <div :class="['mx-4 border-t border-neutral-100 dark:border-neutral-700/50']" />
          <GhostButton
            block size="unset"
            data-testid="mobile-checkin-row"
            :aria-label="t('settings.pages.flux.checkIn.title')"
            :class="['mobile-tool-row min-h-13 rounded-none px-4 py-3']"
            @click="openPanel('checkin')"
          >
            <span aria-hidden="true" :class="['i-solar:calendar-mark-outline size-5 shrink-0 text-neutral-400']" />
            <span :class="['flex-1 text-left text-sm']">{{ t('settings.pages.flux.checkIn.title') }}</span>
            <span
              v-if="checkInStreak > 0"
              data-testid="mobile-checkin-streak"
              :class="[
                'rounded-full px-1.5 py-0.5 text-[11px] font-medium leading-none tabular-nums',
                'bg-primary-500/12 text-primary-600 dark:bg-primary-400/15 dark:text-primary-300',
              ]"
            >
              {{ t('settings.pages.flux.checkIn.streakBadge', { streak: checkInStreak }) }}
            </span>
            <Badge v-else-if="!checkInClaimedToday" dot data-testid="mobile-checkin-dot" />
            <span aria-hidden="true" :class="['i-solar:alt-arrow-right-outline size-4 text-neutral-400']" />
          </GhostButton>
        </template>
        <template v-if="fluxVisible">
          <div :class="['mx-4 border-t border-neutral-100 dark:border-neutral-700/50']" />
          <RouterLink
            :to="AIRI_FLUX_URL"
            data-testid="mobile-flux-row"
            :class="[
              'min-h-13 flex items-center gap-3 px-4 py-3 text-sm',
              'mobile-tool-row hover:bg-primary-500/10 focus-visible:outline-2 focus-visible:outline-primary-500',
            ]"
            @click="settingsOpen = false"
          >
            <span aria-hidden="true" :class="[fluxSubscribed ? 'i-airi-icons:capacitor-outline' : 'i-solar:battery-charge-outline', 'size-5 shrink-0 text-neutral-400']" />
            <span :class="['flex-1']">{{ t('settings.pages.flux.title') }}</span>
            <span :class="['flex items-center gap-1.5 text-sm text-primary-600 font-medium tabular-nums dark:text-primary-400']">
              <span>{{ fluxValue }}</span>
              <Transition name="fade">
                <span
                  v-if="fluxDelta"
                  data-testid="mobile-flux-delta"
                  :class="['text-xs font-semibold leading-none tabular-nums text-primary-500/80 dark:text-primary-300/85']"
                >
                  {{ fluxDelta }}
                </span>
              </Transition>
            </span>
            <span aria-hidden="true" :class="['i-solar:alt-arrow-right-outline size-4 text-neutral-400']" />
          </RouterLink>
        </template>
      </div>
      <section :class="['mb-4']">
        <h3 :class="['mb-2 px-1 text-xs font-semibold text-neutral-500 dark:text-neutral-400']">
          {{ t('stage.mobile-tools.appearance') }}
        </h3>
        <div :class="['overflow-hidden rounded-2xl bg-white dark:bg-neutral-800/60']">
          <div :class="['min-h-13 flex flex-wrap items-center gap-3 px-4 py-3']">
            <span aria-hidden="true" :class="['i-lucide:contrast size-5 shrink-0 text-neutral-400']" />
            <span :class="['shrink-0 text-sm']">{{ t('stage.theme.title') }}</span>
            <!--
              The indicator takes an equal share of the tabs, so the tabs must be equal.
              On a narrow screen they move below the title instead of shrinking.
            -->
            <SelectTab
              v-model="themeMode"
              size="xs"
              tab-space="compact"
              :class="['flex-1 basis-48', '[&_[role=radio]]:min-w-0']"
              :aria-label="t('stage.theme.title')"
              :options="[
                { value: 'auto', label: t('stage.theme.system') },
                { value: 'light', label: t('stage.theme.light') },
                { value: 'dark', label: t('stage.theme.dark') },
              ]"
            />
          </div>
          <div :class="['mx-4 border-t border-neutral-100 dark:border-neutral-700/50']" />
          <GhostButton
            block size="unset"
            :class="['mobile-tool-row min-h-13 rounded-none px-4 py-3']"
            @click="openPanel('background')"
          >
            <span aria-hidden="true" :class="['i-solar:gallery-wide-outline size-5 shrink-0 text-neutral-400']" />
            <span :class="['flex-1 text-left text-sm']">{{ t('stage.mobile-tools.background') }}</span>
            <span aria-hidden="true" :class="['i-solar:alt-arrow-right-outline size-4 text-neutral-400']" />
          </GhostButton>
          <div :class="['mx-4 border-t border-neutral-100 dark:border-neutral-700/50']" />
          <GhostButton
            block size="unset"
            :disabled="!props.viewControlsAvailable"
            :class="['mobile-tool-row min-h-13 rounded-none px-4 py-3']"
            @click="openPanel('view')"
          >
            <span aria-hidden="true" :class="['i-solar:tuning-outline size-5 shrink-0 text-neutral-400']" />
            <span :class="['flex-1 text-left text-sm']">{{ t('stage.mobile-tools.view') }}</span>
            <span aria-hidden="true" :class="['i-solar:alt-arrow-right-outline size-4 text-neutral-400']" />
          </GhostButton>
        </div>
      </section>
      <section :class="['mb-4']">
        <h3 :class="['mb-2 px-1 text-xs font-semibold text-neutral-500 dark:text-neutral-400']">
          {{ t('stage.mobile-tools.sound') }}
        </h3>
        <div :class="['overflow-hidden rounded-2xl bg-white dark:bg-neutral-800/60']">
          <div :class="['min-h-13 flex items-center gap-3 px-4 py-3']">
            <BasicButton
              size="unset"
              :aria-label="characterVoiceEnabled ? t('stage.speech-output.mute') : t('stage.speech-output.unmute')"
              :class="[
                'size-9 shrink-0 rounded-full',
                'text-neutral-500 dark:text-neutral-400',
                characterVoiceEnabled ? '' : 'text-neutral-400 dark:text-neutral-500',
              ]"
              @click="characterVoiceEnabled = !characterVoiceEnabled"
            >
              <span aria-hidden="true" :class="[characterVoiceIcon, 'size-5']" />
            </BasicButton>
            <!--
              NOTICE:
              On iOS, a touch drag on this range does not move the value.
              The modal drawer locks body scroll. The lock adds a document `touchmove` listener that cancels moves outside a scrollable element.
              Source: reka-ui `dist/shared/useBodyScrollLock.js`, `preventDefault` and `checkOverflowScroll`.
              Remove `@touchmove.stop` when reka-ui stops cancelling `touchmove` on range inputs.
            -->
            <RoundRange
              v-model="characterVoiceVolume"
              :aria-label="t('stage.mobile-tools.character-voice')"
              :class="['w-full flex-1', !characterVoiceEnabled && 'opacity-50']"
              @touchmove.stop
            />
          </div>
          <div :class="['mx-4 border-t border-neutral-100 dark:border-neutral-700/50']" />
          <!-- Hearing details live in settings, so the composer keeps only the voice input mode. -->
          <RouterLink
            to="/settings/modules/hearing"
            data-testid="mobile-hearing-settings"
            :class="[
              'min-h-13 flex items-center gap-3 px-4 py-3 text-sm',
              'mobile-tool-row hover:bg-primary-500/10 focus-visible:outline-2 focus-visible:outline-primary-500',
            ]"
            @click="settingsOpen = false"
          >
            <span aria-hidden="true" :class="['i-mingcute:ear-line size-5 shrink-0 text-neutral-400']" />
            <span :class="['flex-1']">{{ t('stage.mobile-tools.hearing') }}</span>
            <span aria-hidden="true" :class="['i-solar:alt-arrow-right-outline size-4 text-neutral-400']" />
          </RouterLink>
        </div>
      </section>
      <section :class="['mb-4']">
        <h3 :class="['mb-2 px-1 text-xs font-semibold text-neutral-500 dark:text-neutral-400']">
          {{ t('stage.mobile-tools.application') }}
        </h3>
        <div :class="['overflow-hidden rounded-2xl bg-white dark:bg-neutral-800/60']">
          <RouterLink
            to="/settings"
            :class="[
              'min-h-13 flex items-center gap-3 px-4 py-3 text-sm',
              'mobile-tool-row hover:bg-primary-500/10 focus-visible:outline-2 focus-visible:outline-primary-500',
            ]"
            @click="settingsOpen = false"
          >
            <span aria-hidden="true" :class="['i-solar:settings-outline size-5 shrink-0 text-neutral-400']" />
            <span :class="['flex-1']">{{ t('stage.mobile-tools.settings') }}</span>
            <span aria-hidden="true" :class="['i-solar:alt-arrow-right-outline size-4 text-neutral-400']" />
          </RouterLink>
          <div :class="['mx-4 border-t border-neutral-100 dark:border-neutral-700/50']" />
          <GhostButton
            block size="unset"
            :class="['mobile-tool-row min-h-13 rounded-none px-4 py-3']"
            @click="openPanel('about')"
          >
            <span aria-hidden="true" :class="['i-solar:info-circle-outline size-5 text-neutral-400']" />
            <span :class="['flex-1 text-left text-sm']">{{ t('stage.mobile-tools.about') }}</span>
            <span aria-hidden="true" :class="['i-solar:alt-arrow-right-outline size-4 text-neutral-400']" />
          </GhostButton>
        </div>
      </section>
    </div>
  </BottomDrawer>
  <BackgroundDialogPicker v-model="backgroundDialogOpen" class="pointer-events-auto" />
  <ActionAbout v-model="aboutOpen" hide-trigger />
  <InboxDrawer v-model:open="notificationsOpen" @back="backToMenu" @after-close="finishNotificationsClose" />
  <DailyCheckInDialog
    v-if="isAuthenticated"
    v-model:open="checkInOpen"
    presentation="drawer"
    :show-back="checkInOpenedFromMenu"
    @back="backToMenuFromCheckIn"
    @after-close="finishCheckInClose"
  />
  <StageAnnouncements
    v-if="props.announcementsClient"
    v-model:open="announcementsOpen"
    :client="props.announcementsClient"
    :client-version="props.announcementsClientVersion"
    presentation="drawer"
    hide-trigger
    :show-back="announcementsOpenedFromMenu"
    :suppress-auto-open="suppressAnnouncementAutoOpen"
    @back="backToMenuFromAnnouncements"
    @after-close="finishAnnouncementsClose"
    @state-change="handleAnnouncementsState"
  />
</template>

<style scoped>
.mobile-settings-actions {
  -webkit-user-select: none;
  -webkit-touch-callout: none;
  -webkit-tap-highlight-color: transparent;
}

.mobile-settings-actions :deep(button:focus-visible),
.mobile-settings-actions :deep(a:focus-visible) {
  outline: none;
}

.mobile-settings-actions.keyboard-navigation :deep(button:focus-visible),
.mobile-settings-actions.keyboard-navigation :deep(a:focus-visible),
.mobile-settings-actions.keyboard-navigation :deep(input[type='range']:focus-visible) {
  @apply rounded-lg outline outline-2 outline-neutral-500;
  outline-offset: -4px;
}

.mobile-settings-actions :deep(input),
.mobile-settings-actions :deep(textarea),
.mobile-settings-actions :deep([contenteditable]:not([contenteditable='false'])) {
  -webkit-user-select: text;
  user-select: text;
  -webkit-touch-callout: default;
}

.mobile-tool-row:not(:disabled):is(:hover, :active) {
  @apply bg-neutral-100 text-neutral-700 dark:bg-neutral-700/50 dark:text-neutral-200;
}

.mobile-tool-row:active {
  transform: none;
}

.mobile-tool-row :deep(.basic-button-content) {
  width: 100%;
  gap: 0.75rem;
}

.mobile-tool-row :deep([aria-hidden]) {
  flex-shrink: 0;
}
</style>
