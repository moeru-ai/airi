<script setup lang="ts">
import type { BubblePart } from '../../../../libs/bubble-cards'
import type { CardEffect, CardScript } from '../../../../libs/bubble-cards/script'

import { provide } from 'vue'

import { useBubbleCardContext } from '../../../../libs/bubble-cards'
import { CardView } from '../../../../libs/cards'
import { cardEventsKey } from '../../../../libs/cards/replies'

/**
 * A part that a card script draws. The script turned the part into `program`, and it answers the events of the parts of
 * the program. `send` writes the next message of the owner. `update` stores a new state and text in the part, and the
 * part draws again from them.
 */
const props = defineProps<{
  part: BubblePart
  program: string
  script: CardScript
  /** The name of the card in the `cards` of the module. Without it, the card sits at the top of the module. */
  card?: string
}>()

const { locked, send, update } = useBubbleCardContext()

async function apply(effect: CardEffect) {
  if ('send' in effect)
    await send(effect.send)
  else
    await update(effect.update.state, effect.update.text)
}

provide(cardEventsKey, {
  emit: (name, value) => {
    const effect = props.script.on({ name, value }, props.part.data, props.part.state, props.card)
    if (effect)
      void apply(effect)
  },
  disabled: locked,
})
</script>

<template>
  <CardView :program="props.program" scripted />
</template>
