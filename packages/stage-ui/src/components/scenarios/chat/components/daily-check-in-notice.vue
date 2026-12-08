<script setup lang="ts">
import { storeToRefs } from 'pinia'
import { useI18n } from 'vue-i18n'

import ChatComposerNotice from './composer-notice.vue'

import { useCheckInStore } from '../../../../stores/checkin'

const { t } = useI18n()
const checkInStore = useCheckInStore()
const { recentReward, noticeVisible } = storeToRefs(checkInStore)
</script>

<template>
  <ChatComposerNotice
    :visible="noticeVisible && recentReward !== null"
    tone="primary"
    icon="i-solar:bolt-bold-duotone"
    :message="recentReward ? t('stage.chat.daily-check-in.granted', { amount: recentReward.amount }) : ''"
    :action-label="t('stage.chat.daily-check-in.dont-show-again')"
    action-test-id="daily-checkin-mute"
    :dismiss-label="t('stage.chat.daily-check-in.dismiss')"
    dismiss-test-id="daily-checkin-dismiss"
    notice-test-id="daily-checkin-notice"
    @action="checkInStore.muteNotice()"
    @dismiss="checkInStore.dismissNotice()"
  />
</template>
