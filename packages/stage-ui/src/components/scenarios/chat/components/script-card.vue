<script setup lang="ts">
import type { BubblePartPlace } from '../../../../libs/bubble-cards'
import type { CardEffect, CardScript } from '../../../../libs/bubble-cards/script'

import { storeToRefs } from 'pinia'
import { provide } from 'vue'

import { CardView } from '../../../../libs/cards'
import { cardEventsKey } from '../../../../libs/cards/replies'
import { useChatSessionStore } from '../../../../stores/chat/session-store'
import { useReplyActions } from '../composables/use-reply-actions'

/**
 * A part that a card script draws. The script turned the data into `program`, and it answers the events of the parts
 * of the program. `send` writes the next message of the owner. `update` stores new data and text in the part, and the
 * part draws again from them.
 */
const props = defineProps<{
  data: unknown
  place: BubblePartPlace
  kind: string
  program: string
  script: CardScript
}>()

const sessions = useChatSessionStore()
const { activeSessionId } = storeToRefs(sessions)
const { locked, send } = useReplyActions(() => props.place.messageId)

async function apply(effect: CardEffect) {
  if ('send' in effect) {
    await send(effect.send)
    return
  }
  // A reply that streams now is not stored yet, so it keeps the data that it has.
  if (props.place.messageId)
    await sessions.storePartData(activeSessionId.value, props.place.messageId, props.kind, props.place.occurrence, effect.update.data, effect.update.text)
}

provide(cardEventsKey, {
  emit: (name, value) => {
    const effect = props.script.on({ name, value }, props.data)
    if (effect)
      void apply(effect)
  },
  disabled: locked,
})
</script>

<template>
  <CardView :program="props.program" />
</template>
