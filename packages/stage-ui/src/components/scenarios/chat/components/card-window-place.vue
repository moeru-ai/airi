<script setup lang="ts">
import type { BubblePart, BubblePartPlace } from '../../../../libs/bubble-cards'
import type { CardWindows } from '../../../../libs/bubble-cards/card-windows'
import type { CardViewState } from '../../../../libs/cards/view-state'

import { errorMessageFrom } from '@moeru/std'
import { Tooltip, TRANSITION_VERTICAL_DURATION, TransitionVertical } from '@proj-airi/ui'
import { useElementSize, useMutationObserver, usePreferredReducedMotion } from '@vueuse/core'
import { computed, provide, shallowReactive, shallowRef, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { cardPlaceKey } from '../../../../libs/bubble-cards/card-ledger'
import { cardActionsRowKey } from '../../../../libs/bubble-cards/card-windows'
import { drawCardFrame } from '../../../../libs/cards/catalog'
import { cardViewKey } from '../../../../libs/cards/view-state'
import { useCardRuntimeStore } from '../../../../stores/chat/card-runtime'
import { cardActionClasses } from './card-actions'

/**
 * The place of a card in a reply, in an app that can give the card a window. It shows the card, or only its head while a
 * window has the card. The row under them has the button that opens and closes the window.
 */
const props = defineProps<{
  windows: CardWindows
  part: BubblePart
  place: BubblePartPlace & { sessionId: string }
  /** Whether a card draws the part now. Without one, the bubble shows the text of the part, and nothing can leave. */
  drawn: boolean
  /** The reply still streams. The button that moves the card stays hidden and disabled until the reply ends. */
  streaming?: boolean
}>()

defineSlots<{ default: () => unknown }>()

const { t } = useI18n()
const runtime = useCardRuntimeStore()

const home = computed(() => {
  const { sessionId, messageId, partId } = props.place
  return messageId ? { sessionId, messageId, partId } : undefined
})
const key = computed(() => home.value && cardPlaceKey(home.value))
const isOut = computed(() => key.value !== undefined && props.windows.out.has(key.value))
props.windows.prepare()

/** The view of a card that had no window yet. It lives as long as this place. */
const firstView: CardViewState = shallowReactive(new Map())
/** The view of a card that came back. It outlives this chat, so each change here also goes to `keepView`. */
const keptView = computed(() => key.value === undefined ? undefined : props.windows.views.get(key.value))
watch(() => keptView.value && Object.fromEntries(keptView.value), () => keptView.value && props.windows.keepView(home.value!, keptView.value))
const view = () => keptView.value ?? firstView
provide(cardViewKey, view)

// A card can be narrower than its bubble. The row and the head that stays end where the card ends.
const box = useTemplateRef<HTMLElement>('box')
const card = shallowRef<HTMLElement>()
const readCard = () => card.value = box.value?.firstElementChild as HTMLElement | undefined
watch(box, readCard, { flush: 'post' })
useMutationObserver(box, readCard, { childList: true })
const { width: cardWidth } = useElementSize(card, undefined, { box: 'border-box' })
/** The last width of the card in this chat. It is undefined while this view has not drawn the card. */
const width = shallowRef<number>()
watch(cardWidth, next => width.value = next || width.value)

const opening = shallowRef(false)
const failed = shallowRef(false)

async function press() {
  if (!home.value || opening.value)
    return
  if (isOut.value)
    return props.windows.close(home.value)
  if (!card.value)
    return
  failed.value = false
  opening.value = true
  try {
    await props.windows.open(home.value, card.value.getBoundingClientRect(), view())
  }
  catch (error) {
    console.warn('[cards] No window opened for the card:', errorMessageFrom(error))
    failed.value = true
  }
  finally {
    opening.value = false
  }
}

const label = computed(() => isOut.value ? t('stage.chat.card-window.put-back') : t('stage.chat.card-window.take-out'))

const row = useTemplateRef<HTMLElement>('row')
provide(cardActionsRowKey, row)

const reducedMotion = usePreferredReducedMotion()
const edgeDuration = computed(() => reducedMotion.value === 'reduce' ? 0 : TRANSITION_VERTICAL_DURATION)

/** The window shows the question of the card. The head in the chat says that one waits, so the owner looks there. */
const asks = computed(() => key.value !== undefined && runtime.held[key.value] !== undefined)

/** The head of the card that left. The text of the part follows the state of the card. */
function Head() {
  return drawCardFrame(
    asks.value
      ? { title: t('stage.chat.card-window.waiting'), icon: 'shield', subtitle: props.part.text }
      : { title: t('stage.chat.card-window.away'), icon: 'picture-in-picture', subtitle: props.part.text },
    { body: [] },
  )
}
</script>

<template>
  <div :class="['w-full max-w-full']">
    <TransitionVertical :duration="edgeDuration">
      <div v-if="isOut" :class="['max-w-full']" :style="width ? { width: `${width}px` } : undefined">
        <Head />
      </div>
    </TransitionVertical>
    <TransitionVertical :duration="edgeDuration">
      <!-- The window starts from the view at the press, so the card takes no input while its window opens. -->
      <div v-if="!isOut" ref="box" :inert="opening">
        <slot />
      </div>
    </TransitionVertical>
    <div v-if="drawn || isOut" :class="['mt-1 h-6 flex items-center justify-end gap-0.5']" :style="width ? { maxWidth: `${width}px` } : undefined">
      <span v-if="failed" role="alert" :class="['min-w-0 truncate text-[11px]', 'text-red-600 dark:text-red-400']">{{ t('stage.chat.card-window.failed') }}</span>
      <!-- The card puts its own buttons here. -->
      <div v-show="!isOut" ref="row" :class="['flex shrink-0 items-center']" />
      <!-- The row keeps its room while the reply streams, so the reply does not grow when the button comes. -->
      <Tooltip :label="label">
        <button
          type="button"
          :inert="streaming || !home"
          :aria-label="label"
          :aria-busy="opening || undefined"
          :aria-disabled="opening || undefined"
          :class="[cardActionClasses, streaming || !home ? 'opacity-0' : '']"
          @click="press"
        >
          <span :class="[opening ? 'i-svg-spinners:ring-resize' : isOut ? 'i-mingcute:back-2-line' : 'i-mingcute:external-link-line', 'text-xs']" aria-hidden="true" />
        </button>
      </Tooltip>
    </div>
  </div>
</template>
