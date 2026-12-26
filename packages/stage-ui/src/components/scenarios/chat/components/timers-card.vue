<script setup lang="ts">
import { computed, h } from 'vue'
import { useI18n } from 'vue-i18n'

import CardTimerList from '../../card-timers/card-timer-list.vue'

import { useBubbleCardContext } from '../../../../libs/bubble-cards'
import { drawCardFrame } from '../../../../libs/cards/catalog'
import { useCardRuntimeStore } from '../../../../stores/chat/card-runtime'
import { useChatSessionStore } from '../../../../stores/chat/session-store'

const { t } = useI18n()
const runtime = useCardRuntimeStore()
const sessions = useChatSessionStore()
const context = useBubbleCardContext()
// A card in an archived chat or in a preview turns its actions off, as every card does, so it lists the timers only.
const readonly = computed(() => context.preview || sessions.sessionMetas[context.place.value.sessionId]?.archivedAt !== undefined)

/**
 * The frame of every card, with the timers as they are now. The card does not keep the timers of its reply, because
 * each row stops a timer that still waits.
 */
function Frame() {
  const count = runtime.timers.length
  return drawCardFrame(
    { title: t('stage.chat.timers.title'), icon: 'alarm', subtitle: count ? t('stage.chat.timers.count', { count }, count) : undefined },
    { body: [h('div', { class: 'px-1 pb-1' }, [h(CardTimerList, { timers: runtime.timers, onCard: true, readonly: readonly.value })])] },
  )
}
</script>

<template>
  <Frame />
</template>
