<script setup lang="ts">
import type { ChatSlicesCard } from '../../../../types/chat'

import { Tooltip } from '@proj-airi/ui'
import { storeToRefs } from 'pinia'
import { computed, inject, provide, ref, shallowRef } from 'vue'
import { useI18n } from 'vue-i18n'

import CardView from '../../../../libs/cards/card-view.vue'

import { useAnalytics } from '../../../../composables/use-analytics'
import { useBubbleCardContext } from '../../../../libs/bubble-cards'
import { cardActionsRowKey } from '../../../../libs/bubble-cards/card-windows'
import { cardRepliesKey } from '../../../../libs/cards/replies'
import { useSettingsDeveloper } from '../../../../stores/settings/developer'
import { cardActionClasses } from './card-actions'

/**
 * A card that the model drew as part of its reply. A card that no longer draws, for example after the parts of a card
 * change, shows its text instead.
 */
const props = defineProps<{
  card: ChatSlicesCard
}>()

const { t } = useI18n()

const broken = ref(false)

// The program is for developers. Only the developer setting that shows tool data as JSON offers it.
const { showToolPayloadsAsJson } = storeToRefs(useSettingsDeveloper())
const showProgram = ref(false)
const programLabel = computed(() => showProgram.value ? t('stage.chat.reply-card.card') : t('stage.chat.reply-card.raw'))
const row = inject(cardActionsRowKey, shallowRef(null))
/** The row that takes the switch. Without one, the switch stays under the card. */
const actionsRow = computed(() => row ? row.value : null)
const offersProgram = computed(() => showToolPayloadsAsJson.value && row !== false)

// A Suggestion or an Input of the card is an action of the reply, as the questions of a reply are. The reply locks all
// of them while one sends.
const { trackReplyCardInteracted } = useAnalytics()
const { locked, send } = useBubbleCardContext()
provide(cardRepliesKey, {
  send: async (text) => {
    const sent = await send(text)
    if (sent)
      trackReplyCardInteracted({ card_type: 'reply_card' })
    return sent
  },
  disabled: locked,
})
</script>

<template>
  <div :class="['w-full flex flex-col gap-1']">
    <pre
      v-if="showToolPayloadsAsJson && showProgram"
      :class="['m-0 rounded-xl px-2.5 py-2', 'whitespace-pre-wrap break-words text-[11px] font-mono', 'text-neutral-800 dark:text-neutral-100', 'bg-neutral-100/90 dark:bg-neutral-900/80']"
    >{{ props.card.program }}</pre>
    <p
      v-else-if="broken"
      :class="['m-0 rounded-xl px-2.5 py-2 text-xs whitespace-pre-wrap break-words', 'text-neutral-700 dark:text-neutral-200', 'bg-neutral-100/90 dark:bg-neutral-900/80']"
    >
      {{ props.card.text }}
    </p>
    <CardView v-else :program="props.card.program" @broken="broken = true" />
    <Teleport :to="actionsRow" :disabled="!actionsRow">
      <div v-if="offersProgram" :class="['flex justify-end']">
        <!-- The same icon switch as on a tool call. It shows the view that it opens: the program, or the card again. -->
        <Tooltip :label="programLabel">
          <button type="button" :aria-label="programLabel" :class="cardActionClasses" @click="showProgram = !showProgram">
            <span :class="[showProgram ? 'i-mingcute:layout-4-line' : 'i-mingcute:code-line', 'text-xs']" aria-hidden="true" />
          </button>
        </Tooltip>
      </div>
    </Teleport>
  </div>
</template>
