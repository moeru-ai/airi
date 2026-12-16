<script setup lang="ts">
import type { AnnouncementClient } from '@proj-airi/stage-ui/composables/announcements'

import HeaderFlux from './header-flux.vue'
import HeaderAvatar from './HeaderAvatar.vue'
import HeaderLink from './HeaderLink.vue'

const props = defineProps<{
  /** Enables Cloud announcements inside the account dropdown menu when set by the host. */
  announcementsClient?: AnnouncementClient
  /** Optional SemVer client version forwarded to Cloud (`null` pauses until resolved). */
  announcementsClientVersion?: string | null
  /** Prevents announcements from auto-opening on non-stage pages such as settings. @default false */
  suppressAnnouncementAutoOpen?: boolean
}>()
</script>

<template>
  <header :class="['mb-1 w-full flex items-center justify-between gap-2']">
    <HeaderLink />
    <div :class="['flex items-center gap-2']">
      <HeaderFlux />
      <HeaderAvatar
        :announcements-client="props.announcementsClient"
        :announcements-client-version="props.announcementsClientVersion"
        :suppress-announcement-auto-open="props.suppressAnnouncementAutoOpen"
      />
    </div>
  </header>
</template>
