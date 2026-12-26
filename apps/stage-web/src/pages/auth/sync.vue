<script setup lang="ts">
import SyncSection from '@proj-airi/stage-pages/pages/settings/account/components/sync-section.vue'

import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { useProfilesStore } from '@proj-airi/stage-ui/stores/profiles'
import { useI18n } from 'vue-i18n'

const { t } = useI18n()
const auth = useAuthStore()
const profiles = useProfilesStore()
</script>

<template>
  <main :class="['mx-auto h-full max-w-md overflow-y-auto', 'flex flex-col gap-5 px-5 py-10']">
    <h1 :class="['text-xl font-semibold']">
      {{ t('server.auth.syncSetup.title') }}
    </h1>
    <p v-if="auth.isAuthenticated || profiles.activeProfile.boundAccountId">
      {{ t('server.auth.syncSetup.bound') }}
    </p>
    <template v-else>
      <p :class="['text-sm text-neutral-600 dark:text-neutral-300']">
        {{ t('server.auth.syncSetup.description') }}
      </p>
      <SyncSection switches-only />
    </template>
    <p :class="['text-sm text-neutral-600 dark:text-neutral-300']">
      {{ t('server.auth.syncSetup.return') }}
    </p>
  </main>
</template>

<route lang="yaml">
meta:
  onboarding: false
</route>
