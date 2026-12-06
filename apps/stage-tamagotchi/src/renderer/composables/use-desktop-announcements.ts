import type { AnnouncementContent } from '@proj-airi/stage-ui/composables/announcements'
import type { EffectScope } from 'vue'

import { useAnnouncementReadState, useAnnouncements } from '@proj-airi/stage-ui/composables/announcements'
import { CLOUD_ANNOUNCEMENTS_FLAG } from '@proj-airi/stage-ui/libs/feature-flags'
import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { useFeatureFlagsStore } from '@proj-airi/stage-ui/stores/feature-flags'
import { computed, effectScope, onScopeDispose, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

interface AnnouncementsSource {
  announcements: Readonly<{ value: readonly AnnouncementContent[] }>
  unreadIds: Readonly<{ value: ReadonlySet<string> }>
  nextAutoOpenAnnouncement: Readonly<{ value: AnnouncementContent | undefined }>
  markSeen: (id: string) => void
  markAutoOpenDismissed: (ids: string[]) => void
}

/**
 * Reads the Cloud announcements of the desktop app and their read state.
 *
 * Use when:
 * - A desktop window shows the announcements entry, its unread dot, or the announcements themselves.
 *
 * Expects:
 * - The `cloud-announcements` flag gates the feature. While it is off, nothing polls Cloud and the lists stay empty.
 *
 * Returns:
 * - `enabled`, the announcements, the unread IDs, `hasUnread`, and `markSeen`.
 * - `nextAutoOpenAnnouncement` and `markAutoOpenDismissed` for the one window that opens announcements by itself.
 *
 * Desktop opens an announcement by itself only when an operator turned on its desktop auto-open switch. Cloud then
 * sends `autoOpen` as true for the desktop client. Otherwise the user opens announcements from the app menu.
 * Guests keep read IDs in local storage, which every window of the app shares. Accounts sync them through Cloud.
 */
export function useDesktopAnnouncements() {
  const featureFlags = useFeatureFlagsStore()
  const auth = useAuthStore()
  const { locale } = useI18n()

  const enabled = computed(() => featureFlags.isEnabled(CLOUD_ANNOUNCEMENTS_FLAG.key))
  const source = shallowRef<AnnouncementsSource>()
  let scope: EffectScope | undefined

  // The Cloud reads live in their own scope, so turning the flag off stops their polling.
  watch(enabled, (on) => {
    scope?.stop()
    scope = undefined
    source.value = undefined
    if (!on)
      return

    scope = effectScope()
    source.value = scope.run(() => {
      const { announcements } = useAnnouncements('desktop', locale)
      const { unreadAnnouncements, nextAutoOpenAnnouncement, markSeen, markAutoOpenDismissed } = useAnnouncementReadState(announcements, {
        signedIn: () => auth.isAuthenticated && auth.hasCredentials,
        accountId: () => auth.user?.id ?? '',
      })
      const unreadIds = computed(() => new Set(unreadAnnouncements.value.map(item => item.id)))
      return { announcements, unreadIds, nextAutoOpenAnnouncement, markSeen, markAutoOpenDismissed }
    })
  }, { immediate: true })

  onScopeDispose(() => scope?.stop())

  const announcements = computed<AnnouncementContent[]>(() => [...(source.value?.announcements.value ?? [])])
  const unreadIds = computed<ReadonlySet<string>>(() => source.value?.unreadIds.value ?? new Set())
  const hasUnread = computed(() => unreadIds.value.size > 0)
  const nextAutoOpenAnnouncement = computed(() => source.value?.nextAutoOpenAnnouncement.value)

  function markSeen(id: string) {
    source.value?.markSeen(id)
  }

  function markAutoOpenDismissed(ids: string[]) {
    source.value?.markAutoOpenDismissed(ids)
  }

  return { enabled, announcements, unreadIds, hasUnread, nextAutoOpenAnnouncement, markSeen, markAutoOpenDismissed }
}
