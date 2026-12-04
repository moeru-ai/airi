<script setup lang="ts">
import { storeToRefs } from 'pinia'
import { useI18n } from 'vue-i18n'

import { useCheckInStore } from '../../../../stores/checkin'

const { t } = useI18n()
const checkInStore = useCheckInStore()
const { recentReward, noticeVisible } = storeToRefs(checkInStore)
</script>

<template>
  <Transition name="fade">
    <div
      v-if="noticeVisible && recentReward"
      role="status"
      aria-live="polite"
      data-testid="daily-checkin-notice"
      :class="[
        'flex items-center justify-between gap-2 rounded-full border px-3 py-1.5 text-xs shadow-sm backdrop-blur-md',
        'border-primary-200/70 bg-primary-50/90 text-primary-700',
        'dark:border-primary-800/60 dark:bg-primary-950/85 dark:text-primary-200',
      ]"
    >
      <span :class="['flex min-w-0 items-center gap-1.5 font-medium']">
        <span aria-hidden="true" :class="['i-solar:bolt-bold-duotone size-3.5 shrink-0 text-primary-500 dark:text-primary-300']" />
        <span :class="['truncate tabular-nums']">
          {{ t('stage.chat.daily-check-in.granted', { amount: recentReward.amount }) }}
        </span>
      </span>
      <span :class="['flex shrink-0 items-center gap-1.5']">
        <button
          type="button"
          data-testid="daily-checkin-mute"
          :class="[
            'cursor-pointer rounded-full px-1.5 py-0.5 text-[11px] font-normal opacity-80 transition-opacity hover:opacity-100',
            'focus-visible:outline-2 focus-visible:outline-primary-500',
          ]"
          @click="checkInStore.muteNotice()"
        >
          {{ t('stage.chat.daily-check-in.dont-show-again') }}
        </button>
        <button
          type="button"
          data-testid="daily-checkin-dismiss"
          :aria-label="t('stage.chat.daily-check-in.dismiss')"
          :title="t('stage.chat.daily-check-in.dismiss')"
          :class="[
            'flex size-5 cursor-pointer items-center justify-center rounded-full opacity-70 transition-opacity hover:bg-primary-500/10 hover:opacity-100',
            'focus-visible:outline-2 focus-visible:outline-primary-500',
          ]"
          @click="checkInStore.dismissNotice()"
        >
          <span aria-hidden="true" :class="['i-solar:close-circle-outline size-3.5']" />
        </button>
      </span>
    </div>
  </Transition>
</template>
