<script setup lang="ts">
import { useAccountSyncStore } from '@proj-airi/stage-ui/stores/account-sync'
import { GhostButton } from '@proj-airi/ui'
import { useIntervalFn, useNow } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { formatRelativeTime } from '../../airi-card/composables/relative-time'

/**
 * The state of the account sync, in one place: everything synced, a count of waiting changes, or a problem with its
 * reason. It shows nothing while nothing syncs. See `docs/ai/adr/2026-12-06-account-sync.md`, section 6.
 */
const { t, locale } = useI18n()
const failureLabels = computed(() => ({
  offline: t('settings.pages.account.sync.status.failed.offline'),
  unauthorized: t('settings.pages.account.sync.status.failed.unauthorized'),
  server: t('settings.pages.account.sync.status.failed.server'),
}))
const accountSync = useAccountSyncStore()
const { state, failure, pending, refused, lastSyncedAt } = storeToRefs(accountSync)
const now = useNow({ scheduler: cb => useIntervalFn(cb, 30_000) })
// The page can open before a chat window started the sync of this window. Without the feature, nothing starts.
watch(() => accountSync.available, available => available && accountSync.start(), { immediate: true })

type View = 'synced' | 'syncing' | 'failed'
const view = computed<View | undefined>(() => {
  if (state.value === 'off')
    return undefined
  if (state.value === 'failed')
    return 'failed'
  return state.value === 'syncing' || pending.value > 0 ? 'syncing' : 'synced'
})

const icons: Record<View, string> = {
  synced: 'i-solar:cloud-check-outline',
  syncing: 'i-solar:cloud-upload-outline',
  failed: 'i-solar:cloud-cross-outline',
}

const title = computed(() => {
  if (view.value === 'failed')
    return failureLabels.value[failure.value ?? 'server']
  if (view.value === 'syncing')
    return pending.value > 0 ? t('settings.pages.account.sync.status.syncing_count', { count: pending.value }, pending.value) : t('settings.pages.account.sync.status.syncing')
  return t('settings.pages.account.sync.status.synced')
})

const detail = computed(() => {
  // `now` makes the text follow the clock.
  if (view.value !== 'synced' || lastSyncedAt.value === undefined || !now.value)
    return undefined
  return t('settings.pages.account.sync.status.last_synced', { when: formatRelativeTime(lastSyncedAt.value, locale.value) })
})
</script>

<template>
  <div
    v-if="view"
    role="status"
    :data-sync-state="view"
    :class="['flex flex-col gap-2 max-w-unset md:max-w-md', 'rounded-lg px-3 py-2', 'bg-neutral-100 dark:bg-neutral-900']"
  >
    <div :class="['flex items-center gap-3']">
      <div
        aria-hidden="true"
        :class="[
          icons[view],
          'size-5 shrink-0',
          view === 'failed' ? 'text-amber-600 dark:text-amber-400' : 'text-neutral-500 dark:text-neutral-400',
        ]"
      />
      <div :class="['min-w-0 flex-1 flex flex-col']">
        <span :class="['text-sm font-medium']">{{ title }}</span>
        <span v-if="detail" :class="['text-xs text-neutral-500 dark:text-neutral-400']">{{ detail }}</span>
      </div>
      <GhostButton
        v-if="view === 'failed'"
        size="sm"
        :label="t('settings.pages.account.sync.status.retry')"
        @click="accountSync.synchronize()"
      />
    </div>
    <p v-if="refused.length > 0" :class="['text-xs text-amber-700 dark:text-amber-400']">
      {{ t('settings.pages.account.sync.status.refused', { count: refused.length }, refused.length) }}
    </p>
  </div>
</template>
