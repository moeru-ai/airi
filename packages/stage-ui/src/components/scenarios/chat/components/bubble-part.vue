<script setup lang="ts">
import type { BubbleCardContext, BubbleCardEntry, BubblePart, BubblePartPlace } from '../../../../libs/bubble-cards'

import { isEqual } from 'es-toolkit'
import { storeToRefs } from 'pinia'
import { computed, h, inject, onErrorCaptured, provide, shallowReactive, shallowRef, watch } from 'vue'

import CardRunRecord from './card-run-record.vue'
import CardWindowPlace from './card-window-place.vue'

import { bubbleCardContextKey, cardKeyOf, NO_CALLS } from '../../../../libs/bubble-cards'
import { cardWindowsKey } from '../../../../libs/bubble-cards/card-windows'
import { useChatSessionStore } from '../../../../stores/chat/session-store'
import { chatBubbleCards } from '../bubble-cards'
import { useReplyActions } from '../composables/use-reply-actions'

/**
 * One part of a bubble. It asks the cards of its kind from the top of the stack down, and the first card that draws it
 * wins. A card that refuses the data, returns no program, or throws while it draws lets the part fall to the card under
 * it. A part that no card draws shows its text.
 *
 * Every card gets the same context: the place of the part, whether its actions lock, and its actions.
 */
const props = defineProps<{
  part: BubblePart
  place: BubblePartPlace
  /**
   * The cards that can draw the part, from the top down, for a card that is not in the table yet, for example the card of
   * a proposed recipe.
   * @default the stack of the kind in the card table
   */
  cards?: readonly BubbleCardEntry[]
  /**
   * A preview takes the presses of the owner and keeps its state here. It sends nothing and stores nothing, so the owner
   * can try a card before saving its recipe.
   */
  preview?: boolean
  /**
   * The part stands in a reply of the chat, so a card that works on its own can leave for a window. A part in another
   * place, for example in a row of a tool call, stays there.
   */
  inReply?: boolean
  /** The reply that holds the part is still being written. */
  streaming?: boolean
}>()

const sessions = useChatSessionStore()
const { activeSessionId } = storeToRefs(sessions)

// The part belongs to the session that the chat shows when it mounts. An action that ends after a switch of session
// still goes to the session of the part.
const sessionId = props.place.sessionId ?? activeSessionId.value
const place = computed(() => ({ ...props.place, sessionId }))
const actions = useReplyActions(() => props.place.messageId, sessionId)
const locked = computed(() => !props.preview && actions.locked.value)

/**
 * A state that the card wrote while the reply streams. The chat has not stored the reply yet, so the part shows the
 * state from here, and the store writes it once the reply has an id.
 */
const unsaved = shallowRef<{ state: unknown, text: string }>()
const shown = computed<BubblePart>(() => unsaved.value ? { ...props.part, ...unsaved.value } : props.part)

async function save() {
  const messageId = props.place.messageId
  if (!unsaved.value || !messageId)
    return
  // A synced action clones its arguments, and a reactive value does not clone.
  await sessions.storePartState(sessionId, messageId, props.part.id, structuredClone(unsaved.value.state), unsaved.value.text)
}
watch(() => props.place.messageId, () => void save())
// The stored part catches up after the store writes it, and only then the part stops showing the state from here.
watch(() => props.part, (part) => {
  if (unsaved.value && part.text === unsaved.value.text && isEqual(part.state, unsaved.value.state))
    unsaved.value = undefined
})

const context: BubbleCardContext = {
  place,
  locked,
  // An approval card turns its preview off once the owner decides, so a card reads the value each time.
  get preview() {
    return Boolean(props.preview)
  },
  send: async text => !props.preview && Boolean(await actions.send(text)),
  update: async (state, text) => {
    unsaved.value = { state, text }
    await save()
  },
}
provide(bubbleCardContextKey, context)

/** The cards that threw while they drew this part. A new part asks them again. */
const failed = shallowReactive(new Set<BubbleCardEntry>())
watch(() => props.part.kind, () => failed.clear())

const drawn = computed(() => {
  const stack = props.cards?.filter(card => card.kind === shown.value.kind) ?? chatBubbleCards.stackOf(shown.value.kind)
  for (const card of stack) {
    if (failed.has(card))
      continue
    const view = card.draw(shown.value)
    if (view)
      return { card, view }
  }
  return undefined
})

onErrorCaptured((error) => {
  const card = drawn.value?.card
  if (!card)
    return true
  console.warn(`The card of "${card.kind}" failed to draw a part. The card under it draws instead.`, error)
  failed.add(card)
  return false
})

const cardWindows = inject(cardWindowsKey, undefined)
/**
 * A card that works on its own drew the part in a reply, so it can leave for a window, and the record of its scripts
 * shows under it. A part with a record keeps it while its recipe is off. The place stays once it did. A recipe that turns off takes the card away, and its window closes. The
 * place then closes the gap between the frame and the text of the part.
 */
const standalone = shallowRef(false)
watch(() => Boolean(props.inReply && (drawn.value?.card.standalone || shown.value.calls?.length)), can => standalone.value ||= can, { immediate: true, flush: 'sync' })

/** The card, or the text of a part that no card draws. */
function Content() {
  if (drawn.value)
    return h(drawn.value.view.component, { key: cardKeyOf(drawn.value.card), ...drawn.value.view.props })
  if (!shown.value.text)
    return undefined
  return h('p', { class: ['m-0 flex items-center gap-1.5 text-sm', 'text-neutral-500 dark:text-neutral-400'] }, [
    h('span', { 'class': ['i-mingcute:information-line shrink-0'], 'aria-hidden': 'true' }),
    h('span', { class: ['min-w-0 break-words'] }, shown.value.text),
  ])
}

defineExpose({
  /** Whether a card draws the part. Otherwise the bubble shows its text. */
  drawn: computed(() => drawn.value !== undefined),
})
</script>

<template>
  <CardWindowPlace v-if="cardWindows && standalone" :windows="cardWindows" :part="shown" :place="place" :drawn="drawn !== undefined" :streaming="streaming">
    <Content />
  </CardWindowPlace>
  <div v-else-if="standalone" :class="['max-w-xl w-full']">
    <!-- The card stays above the record, also while the record opens from under it. -->
    <div :class="['relative z-1']">
      <Content />
    </div>
    <CardRunRecord :calls="shown.calls ?? NO_CALLS" :place="place" :alone="!drawn" />
  </div>
  <Content v-else />
</template>
