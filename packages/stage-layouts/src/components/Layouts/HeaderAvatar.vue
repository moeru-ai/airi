<script setup lang="ts">
import type { AnnouncementClient } from '@proj-airi/stage-ui/composables/announcements'

import { InboxPopover, StageAnnouncements } from '@proj-airi/stage-ui/components'
import { DailyCheckInDialog } from '@proj-airi/stage-ui/components/scenarios/flux'
import { signOut } from '@proj-airi/stage-ui/libs/auth'
import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { useCheckInStore } from '@proj-airi/stage-ui/stores/checkin'
import { useInboxStore } from '@proj-airi/stage-ui/stores/inbox'
import { Avatar, Badge, DropdownMenu } from '@proj-airi/ui'
import { storeToRefs } from 'pinia'
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
} from 'reka-ui'
import { computed, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'

const props = defineProps<{
  /** Shows only the account control on the mobile Stage. @default false */
  compact?: boolean
  /** Enables Cloud announcements inside the account dropdown menu when set by the host. */
  announcementsClient?: AnnouncementClient
  /** Optional SemVer client version forwarded to Cloud (`null` pauses until resolved). */
  announcementsClientVersion?: string | null
  /** Prevents announcements from auto-opening on non-stage pages such as settings. @default false */
  suppressAnnouncementAutoOpen?: boolean
}>()

const authStore = useAuthStore()
const { isAuthenticated, user } = storeToRefs(authStore)
const { t } = useI18n()

const userName = computed(() => user.value?.name)
const userAvatar = computed(() => user.value?.image)

// Flux is not repeated here. The Flux entry next to this menu shows it on every page.

const { unread } = storeToRefs(useInboxStore())
const checkInStore = useCheckInStore()
const {
  menuEnabled: checkInEnabled,
  menuClaimedToday: checkInClaimedToday,
  menuCurrentStreak: checkInStreak,
} = storeToRefs(checkInStore)
const menuOpen = shallowRef(false)
/** The Notifications card opens below the account pill after the account menu closes. */
const notificationsOpen = shallowRef(false)
const notificationsLabel = computed(() => unread.value > 0
  ? t('stage.notifications.open-unread', { count: unread.value })
  : t('stage.notifications.open'))

const checkInOpen = shallowRef(false)
const announcementsOpen = shallowRef(false)
const announcementsCount = shallowRef(0)
const announcementsHasUnread = shallowRef(false)
const hasAnnouncements = computed(() => Boolean(props.announcementsClient) && announcementsCount.value > 0)
const hasUnreadAnnouncements = computed(() => Boolean(props.announcementsClient) && announcementsHasUnread.value)
const hasMenuUnread = computed(() => (isAuthenticated.value && unread.value > 0) || hasUnreadAnnouncements.value)
const suppressAnnouncementAutoOpen = computed(() =>
  Boolean(props.suppressAnnouncementAutoOpen)
  || menuOpen.value
  || notificationsOpen.value
  || checkInOpen.value,
)

watch([isAuthenticated, menuOpen], ([signedIn, opened]) => {
  if (signedIn || opened)
    void checkInStore.ensureStatusLoaded()
}, { immediate: true })

watch(() => props.announcementsClient, (client) => {
  if (client)
    return
  announcementsCount.value = 0
  announcementsHasUnread.value = false
  announcementsOpen.value = false
})

function handleAnnouncementsState(state: { count: number, hasUnread: boolean }) {
  announcementsCount.value = state.count
  announcementsHasUnread.value = state.hasUnread
}

function openNotifications() {
  announcementsOpen.value = false
  checkInOpen.value = false
  notificationsOpen.value = true
}

function openAnnouncements() {
  notificationsOpen.value = false
  checkInOpen.value = false
  announcementsOpen.value = true
}

function openCheckIn() {
  notificationsOpen.value = false
  announcementsOpen.value = false
  checkInOpen.value = true
}

const menuItemClasses = [
  'group w-full flex cursor-pointer select-none items-center gap-3 rounded-lg px-3 py-2',
  'text-sm leading-none outline-none text-neutral-700 dark:text-neutral-200',
  'data-[highlighted]:bg-primary-100/80 dark:data-[highlighted]:bg-primary-900/40',
  'transition-colors duration-150 ease-in-out',
]
</script>

<template>
  <InboxPopover v-model:open="notificationsOpen" side="bottom" align="end">
    <div :class="['flex items-center gap-2']">
      <DropdownMenu
        v-model:open="menuOpen"
        align="end"
        :content-class="['w-60']"
        variant="blurry"
        @close-auto-focus="event => { if (announcementsOpen || checkInOpen) event.preventDefault() }"
      >
        <template #trigger>
          <button
            type="button"
            :aria-label="userName || t('settings.pages.account.title')"
            :class="[
              'group h-10 flex items-center gap-2 rounded-full border-2 p-1 outline-none shadow-sm backdrop-blur-md',
              compact ? 'size-11 justify-center focus-visible:ring-2 focus-visible:ring-primary-500' : 'pl-1 pr-3',
              'border-neutral-100/60 bg-neutral-50/70 dark:border-neutral-800/30 dark:bg-neutral-800/70',
              'hover:bg-neutral-100 data-[state=open]:bg-neutral-100',
              'dark:hover:bg-neutral-800 dark:data-[state=open]:bg-neutral-800',
              'data-[state=open]:ring-2 data-[state=open]:ring-primary-500/20',
              'transition-colors duration-200 ease-in-out',
              'relative',
            ]"
            @click="authStore.updateCredits()"
          >
            <!-- Unread Notifications and Announcements are in this menu. A fixed-size dot keeps the pill width stable. -->
            <Badge
              v-if="hasMenuUnread"
              dot
              data-testid="account-notifications-dot"
              :class="['pointer-events-none absolute left-6.5 top-0.5 ring-2 ring-neutral-50 dark:ring-neutral-800']"
            />
            <Avatar
              v-if="isAuthenticated"
              :src="userAvatar"
              :seed="user?.id"
              :class="[
                'h-7 w-7 rounded-full',
                'bg-neutral-200 text-neutral-500 dark:bg-neutral-700 dark:text-neutral-400',
              ]"
            />
            <span
              v-else
              :class="[
                'size-7 flex items-center justify-center rounded-full',
                'bg-neutral-200 text-neutral-500 dark:bg-neutral-700 dark:text-neutral-300',
              ]"
            >
              <span :class="['i-solar:user-bold-duotone size-4']" aria-hidden="true" />
            </span>

            <span
              v-if="isAuthenticated && userName && !compact"
              :class="[
                'max-w-[100px] hidden truncate text-sm font-medium sm:block',
                'text-neutral-700 dark:text-neutral-200',
              ]"
            >
              {{ userName }}
            </span>
            <div
              v-if="!compact"
              :class="[
                'i-solar:alt-arrow-down-linear text-neutral-400',
                'transition-transform duration-200',
                'group-data-[state=open]:rotate-180',
              ]"
            />
          </button>
        </template>

        <template v-if="isAuthenticated">
          <div :class="['px-3 py-2']">
            <p :class="['text-xs text-neutral-500 dark:text-neutral-400']">
              {{ t('settings.pages.account.signedInAs') }}
            </p>
            <p :class="['truncate text-sm font-medium text-neutral-900 dark:text-white']">
              {{ userName }}
            </p>
          </div>

          <DropdownMenuSeparator :class="['mx-2 my-1 h-px bg-neutral-200/80 dark:bg-neutral-700/80']" />

          <DropdownMenuItem as-child @select="openNotifications">
            <button
              type="button"
              data-testid="account-notifications-item"
              :aria-label="notificationsLabel"
              :class="menuItemClasses"
            >
              <span :class="['i-solar:bell-bold-duotone text-lg text-neutral-400 transition group-hover:text-primary-500']" aria-hidden="true" />
              <span :class="['flex-1 text-left']">{{ t('stage.notifications.title') }}</span>
              <Badge :count="unread" />
            </button>
          </DropdownMenuItem>

          <DropdownMenuItem v-if="hasAnnouncements" as-child @select="openAnnouncements">
            <button
              type="button"
              data-testid="account-announcements-item"
              :aria-label="t('stage.announcements.open')"
              :class="menuItemClasses"
            >
              <span :class="['i-solar:document-text-bold-duotone text-lg text-neutral-400 transition group-hover:text-primary-500']" aria-hidden="true" />
              <span :class="['flex-1 text-left']">{{ t('stage.announcements.title') }}</span>
              <Badge v-if="hasUnreadAnnouncements" dot data-testid="account-announcements-unread-dot" />
            </button>
          </DropdownMenuItem>

          <DropdownMenuItem v-if="checkInEnabled" as-child @select="openCheckIn">
            <button
              type="button"
              data-testid="account-checkin-item"
              :aria-label="t('settings.pages.flux.checkIn.title')"
              :class="menuItemClasses"
            >
              <span :class="['i-solar:calendar-mark-bold-duotone text-lg text-neutral-400 transition group-hover:text-primary-500']" aria-hidden="true" />
              <span :class="['flex-1 text-left']">{{ t('settings.pages.flux.checkIn.title') }}</span>
              <span
                v-if="checkInStreak > 0"
                data-testid="account-checkin-streak"
                :class="[
                  'rounded-full px-1.5 py-0.5 text-[11px] font-medium leading-none tabular-nums',
                  'bg-primary-500/12 text-primary-600 dark:bg-primary-400/15 dark:text-primary-300',
                ]"
              >
                {{ t('settings.pages.flux.checkIn.streakBadge', { streak: checkInStreak }) }}
              </span>
              <Badge v-else-if="!checkInClaimedToday" dot data-testid="account-checkin-dot" />
            </button>
          </DropdownMenuItem>

          <DropdownMenuItem as-child>
            <RouterLink
              to="/settings/account"
              :class="menuItemClasses"
            >
              <span :class="['i-solar:user-id-bold-duotone text-lg text-neutral-400 transition group-hover:text-primary-500']" aria-hidden="true" />
              {{ t('settings.pages.account.profile.title') }}
            </RouterLink>
          </DropdownMenuItem>

          <DropdownMenuItem as-child>
            <RouterLink
              to="/settings"
              :class="menuItemClasses"
            >
              <span :class="['i-solar:settings-minimalistic-bold-duotone text-lg text-neutral-400 transition group-hover:text-primary-500']" aria-hidden="true" />
              {{ t('settings.title') }}
            </RouterLink>
          </DropdownMenuItem>

          <DropdownMenuSeparator :class="['mx-2 my-1 h-px bg-neutral-200/80 dark:bg-neutral-700/80']" />

          <DropdownMenuItem as-child>
            <button
              type="button"
              :class="[
                'group w-full flex cursor-pointer select-none items-center gap-3 rounded-lg px-3 py-2',
                'text-sm leading-none outline-none text-red-600 dark:text-red-400',
                'data-[highlighted]:bg-red-50 dark:data-[highlighted]:bg-red-900/20',
                'transition-colors duration-150 ease-in-out',
              ]"
              @click="signOut"
            >
              <span :class="['i-solar:logout-3-bold-duotone text-lg transition group-hover:text-red-600 dark:group-hover:text-red-400']" aria-hidden="true" />
              {{ t('settings.pages.account.logout') }}
            </button>
          </DropdownMenuItem>
        </template>

        <template v-else>
          <DropdownMenuItem as-child>
            <button
              type="button"
              :class="menuItemClasses"
              @click="authStore.requestLogin()"
            >
              <span :class="['i-solar:login-3-bold-duotone text-lg text-neutral-400 transition group-hover:text-primary-500']" aria-hidden="true" />
              {{ t('stage.mobile-tools.sign-in') }}
            </button>
          </DropdownMenuItem>

          <DropdownMenuSeparator :class="['mx-2 my-1 h-px bg-neutral-200/80 dark:bg-neutral-700/80']" />

          <DropdownMenuItem v-if="hasAnnouncements" as-child @select="openAnnouncements">
            <button
              type="button"
              data-testid="account-announcements-item"
              :aria-label="t('stage.announcements.open')"
              :class="menuItemClasses"
            >
              <span :class="['i-solar:document-text-bold-duotone text-lg text-neutral-400 transition group-hover:text-primary-500']" aria-hidden="true" />
              <span :class="['flex-1 text-left']">{{ t('stage.announcements.title') }}</span>
              <Badge v-if="hasUnreadAnnouncements" dot data-testid="account-announcements-unread-dot" />
            </button>
          </DropdownMenuItem>

          <DropdownMenuItem v-if="checkInEnabled" as-child @select="openCheckIn">
            <button
              type="button"
              data-testid="account-checkin-item"
              :aria-label="t('settings.pages.flux.checkIn.title')"
              :class="menuItemClasses"
            >
              <span :class="['i-solar:calendar-mark-bold-duotone text-lg text-neutral-400 transition group-hover:text-primary-500']" aria-hidden="true" />
              <span :class="['flex-1 text-left']">{{ t('settings.pages.flux.checkIn.title') }}</span>
              <span
                v-if="checkInStreak > 0"
                data-testid="account-checkin-streak"
                :class="[
                  'rounded-full px-1.5 py-0.5 text-[11px] font-medium leading-none tabular-nums',
                  'bg-primary-500/12 text-primary-600 dark:bg-primary-400/15 dark:text-primary-300',
                ]"
              >
                {{ t('settings.pages.flux.checkIn.streakBadge', { streak: checkInStreak }) }}
              </span>
              <Badge v-else-if="!checkInClaimedToday" dot data-testid="account-checkin-dot" />
            </button>
          </DropdownMenuItem>

          <DropdownMenuItem as-child>
            <RouterLink
              to="/settings"
              :class="menuItemClasses"
            >
              <span :class="['i-solar:settings-minimalistic-bold-duotone text-lg text-neutral-400 transition group-hover:text-primary-500']" aria-hidden="true" />
              {{ t('settings.title') }}
            </RouterLink>
          </DropdownMenuItem>
        </template>
      </DropdownMenu>
    </div>
  </InboxPopover>
  <DailyCheckInDialog
    v-if="isAuthenticated"
    v-model:open="checkInOpen"
    presentation="dialog"
  />
  <StageAnnouncements
    v-if="props.announcementsClient"
    v-model:open="announcementsOpen"
    :client="props.announcementsClient"
    :client-version="props.announcementsClientVersion"
    presentation="modal"
    hide-trigger
    :suppress-auto-open="suppressAnnouncementAutoOpen"
    @state-change="handleAnnouncementsState"
  />
</template>
