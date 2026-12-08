<script setup lang="ts">
import { storeToRefs } from 'pinia'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import ChatComposerNotice from './composer-notice.vue'

import { AIRI_FLUX_URL } from '../../../../constants/public-links'
import { useCheckInStore } from '../../../../stores/checkin'

const { t } = useI18n()
const checkInStore = useCheckInStore()
const { recentReward, noticeVisible } = storeToRefs(checkInStore)

const message = computed(() => {
  const reward = recentReward.value
  if (!reward)
    return ''
  if (reward.currentStreak > 0)
    return t('stage.chat.daily-check-in.granted-with-streak', { amount: reward.amount, streak: reward.currentStreak })
  return t('stage.chat.daily-check-in.granted', { amount: reward.amount })
})
</script>

<template>
  <ChatComposerNotice
    :visible="noticeVisible && recentReward !== null"
    tone="primary"
    icon="i-solar:bolt-bold-duotone"
    :message="message"
    :to="AIRI_FLUX_URL"
    :action-label="t('stage.chat.daily-check-in.dont-show-again')"
    action-test-id="daily-checkin-mute"
    :dismiss-label="t('stage.chat.daily-check-in.dismiss')"
    dismiss-test-id="daily-checkin-dismiss"
    notice-test-id="daily-checkin-notice"
    @action="checkInStore.muteNotice()"
    @dismiss="checkInStore.dismissNotice()"
  />
</template>
