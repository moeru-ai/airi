<script setup lang="ts">
import { h } from 'vue'
import { useI18n } from 'vue-i18n'

import CardTimerList from '../../card-timers/card-timer-list.vue'

import { drawCardFrame } from '../../../../libs/cards/catalog'
import { useCardRuntimeStore } from '../../../../stores/chat/card-runtime'

const { t } = useI18n()
const runtime = useCardRuntimeStore()

/**
 * The frame of every card, with the timers as they are now. The card does not keep the timers of its reply, because
 * each row stops a timer that still waits.
 */
function Frame() {
  const count = runtime.timers.length
  return drawCardFrame(
    { title: t('stage.chat.timers.title'), icon: 'alarm', subtitle: count ? t('stage.chat.timers.count', { count }, count) : undefined },
    { body: [h('div', { class: 'px-1 pb-1' }, [h(CardTimerList, { timers: runtime.timers, compact: true })])] },
  )
}
</script>

<template>
  <Frame />
</template>
