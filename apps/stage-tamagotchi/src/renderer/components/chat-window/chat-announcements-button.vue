<script setup lang="ts">
import type { ChatHeaderButtonVariant } from './chat-header-button'

import { StageAnnouncements } from '@proj-airi/stage-ui/components'
import { CLOUD_ANNOUNCEMENTS_FLAG } from '@proj-airi/stage-ui/libs/feature-flags'
import { useFeatureFlagsStore } from '@proj-airi/stage-ui/stores/feature-flags'
import { DockButton } from '@proj-airi/ui'
import { computed, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { chatHeaderButtonClass } from './chat-header-button'

/**
 * Opens the Cloud announcements of the desktop app from a chat header.
 *
 * The button shows only while the `cloud-announcements` flag is on and Cloud has an announcement. A dot marks unread
 * announcements. An unread announcement that Cloud marks for auto-open opens by itself, unless `suppressAutoOpen` is set.
 */
const props = withDefaults(defineProps<{
  variant?: ChatHeaderButtonVariant
  /** Stops automatic opening, for example while the floating chat is folded and nobody sees it. @default false */
  suppressAutoOpen?: boolean
}>(), {
  variant: 'plain',
  suppressAutoOpen: false,
})

const { t } = useI18n()
const featureFlags = useFeatureFlagsStore()
const enabled = computed(() => featureFlags.isEnabled(CLOUD_ANNOUNCEMENTS_FLAG.key))

const open = shallowRef(false)
const count = shallowRef(0)
const hasUnread = shallowRef(false)

watch(enabled, (on) => {
  if (on)
    return
  open.value = false
  count.value = 0
  hasUnread.value = false
})

function handleStateChange(state: { count: number, hasUnread: boolean }) {
  count.value = state.count
  hasUnread.value = state.hasUnread
}
</script>

<template>
  <template v-if="enabled">
    <template v-if="count > 0">
      <!-- The dock decides the size of the icon, so the unread dot sits on a wrapper over the button. -->
      <span v-if="props.variant === 'dock'" :class="['relative inline-flex shrink-0']">
        <DockButton
          data-testid="chat-announcements-button"
          icon="i-solar:document-text-outline"
          :label="t('stage.announcements.open')"
          @click="open = true"
        />
        <span
          v-if="hasUnread"
          data-testid="chat-announcements-unread-dot"
          aria-hidden="true"
          :class="['pointer-events-none absolute right-1 top-1 size-1.5 rounded-full bg-primary-500 dark:bg-primary-400']"
        />
      </span>
      <button
        v-else
        type="button"
        data-testid="chat-announcements-button"
        :class="[chatHeaderButtonClass(), 'relative']"
        :title="t('stage.announcements.open')"
        :aria-label="t('stage.announcements.open')"
        @click="open = true"
      >
        <div aria-hidden="true" class="i-solar:document-text-outline" />
        <span
          v-if="hasUnread"
          data-testid="chat-announcements-unread-dot"
          aria-hidden="true"
          :class="['absolute right-1 top-1 size-1.5 rounded-full bg-primary-500 dark:bg-primary-400']"
        />
      </button>
    </template>
    <StageAnnouncements
      v-model:open="open"
      client="desktop"
      presentation="modal"
      hide-trigger
      :suppress-auto-open="props.suppressAutoOpen"
      @state-change="handleStateChange"
    />
  </template>
</template>
