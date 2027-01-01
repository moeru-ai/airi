<script setup lang="ts">
import type { ResizeDirection } from '@proj-airi/electron-eventa'
import type { CardHome } from '@proj-airi/stage-ui/libs/bubble-cards/card-windows'
import type { CSSProperties } from 'vue'

import type { CardWindowFit } from '../../shared/eventa'
import type { WindowDelta } from '../utils/window-arrow-keys'

import { defineInvokeHandler } from '@moeru/eventa'
import { errorMessageFrom } from '@moeru/std'
import { getElectronEventaContext, useElectronEventaInvoke } from '@proj-airi/electron-vueuse'
import { isElectronWindow } from '@proj-airi/stage-shared'
import { ChatBubblePart, chatOwnerSendKey, replyPartOf, useRecipeCardRegistrations } from '@proj-airi/stage-ui/components/scenarios/chat'
import { useBackdropSurface } from '@proj-airi/stage-ui/composables/backdrop-surface'
import { cardActionsRowKey } from '@proj-airi/stage-ui/libs/bubble-cards/card-windows'
import { cardViewKey } from '@proj-airi/stage-ui/libs/cards/view-state'
import { useChatStore } from '@proj-airi/stage-ui/stores/chat'
import { useCardViewsStore } from '@proj-airi/stage-ui/stores/chat/card-views'
import { useChatSessionStore } from '@proj-airi/stage-ui/stores/chat/session-store'
import { useRecipesStore } from '@proj-airi/stage-ui/stores/recipes'
import { dockItemClasses, Tooltip } from '@proj-airi/ui'
import { until, useAsyncState, useEventListener, useResizeObserver, useWindowSize } from '@vueuse/core'
import { computed, nextTick, onMounted, onScopeDispose, provide, shallowRef, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { CARD_WINDOW_FRAME } from '../../shared/card-window-frame'
import { electronAppIsWayland, electronCardWindowDraw, electronCardWindowFit, electronCardWindowMounted, electronCardWindowsClose, electronCardWindowShown, electronCardWindowsPrepare } from '../../shared/eventa'
import { useWindowControls } from '../composables/use-window-controls'
import { artistryToolReferences } from '../stores/tools'
import { handleArrowKey } from '../utils/window-arrow-keys'

/**
 * A card of a reply in a window of its own. The page loads while its window is hidden, and draws the card that the main
 * process names.
 *
 * The window is the whole card at one scale. The card keeps the layout that it has in the chat. The hand changes the
 * scale from the edges, and a card that changes its height changes the height of the window.
 */

const { t } = useI18n()
const sessions = useChatSessionStore()
const recipes = useRecipesStore()
const chat = useChatStore()
const cardViews = useCardViewsStore()
const { settled } = useRecipeCardRegistrations()
const { close } = useWindowControls()
const reportMounted = useElectronEventaInvoke(electronCardWindowMounted)
const fit = useElectronEventaInvoke(electronCardWindowFit)
const putBack = useElectronEventaInvoke(electronCardWindowsClose)
const prepareNext = useElectronEventaInvoke(electronCardWindowsPrepare)

const home = shallowRef<CardHome>()
/** The card is unfolded. It is undefined while the window waits hidden, where the card has its layout already. */
const shown = shallowRef<boolean>()
/** The side of the chat. The card unfolds out of the bottom corner on this side, and folds back into it. */
const side = shallowRef<'left' | 'right'>('right')

// A card sends the messages of the owner as the chat does.
provide(chatOwnerSendKey, payload => chat.submit({ ...payload, tools: artistryToolReferences }))
// The bar holds the buttons of the window only. The card shows its small buttons in the chat.
provide(cardActionsRowKey, false)

const view = computed(() => home.value && cardViews.viewOf(home.value))
provide(cardViewKey, () => view.value)

const part = computed(() => {
  if (!home.value)
    return undefined
  const { sessionId, messageId, partId } = home.value
  const message = sessions.getSessionMessagesIfLoaded(sessionId)?.find(message => message.id === messageId)
  return message?.role === 'assistant' ? message.slices?.map(replyPartOf).find(part => part?.id === partId) : undefined
})
const bubble = useTemplateRef<InstanceType<typeof ChatBubblePart>>('bubble')

/** The width of the card in the chat. The card keeps its layout at this width, so its lines break at the same words. */
const cardWidth = shallowRef(0)
/** The height of the card at a scale of 1. The size of an element leaves out the scale and the fold. */
const height = shallowRef(0)
const { width: windowWidth, height: windowHeight } = useWindowSize()
// The size of the window changes before the layout of a frame, so the card and its window scale in one frame.
const scale = computed(() => {
  const byWidth = (windowWidth.value - 2 * CARD_WINDOW_FRAME.side) / cardWidth.value
  // The bar keeps the window this wide over a card that is far too high. The height then decides the scale.
  if (windowWidth.value > 2 * (CARD_WINDOW_FRAME.side + CARD_WINDOW_FRAME.button))
    return byWidth
  return Math.min(byWidth, (windowHeight.value - CARD_WINDOW_FRAME.top - CARD_WINDOW_FRAME.side) / height.value)
})
/** Centers a card that is narrower than the bar over it. */
const inset = computed(() => (windowWidth.value - 2 * CARD_WINDOW_FRAME.side - cardWidth.value * scale.value) / 2)

onMounted(async () => {
  // The window waits with its stores read and the cards of the recipes loaded, so a card draws at once.
  try {
    await sessions.initialize()
    await recipes.ready()
  }
  catch (error) {
    // The main process waits for this page. A window that closes ends the wait, and the chat says that no window opened.
    console.warn('[card-window] The stores did not load:', errorMessageFrom(error))
    return close()
  }
  await until(settled).toBe(true)
  await reportMounted()
})

// Without a card, for example after the reply was deleted or the recipe turned off, the window has nothing to show.
watch(() => home.value !== undefined && settled.value && !bubble.value?.drawn, empty => empty && void putBack(home.value!), { flush: 'post' })

onScopeDispose(getElectronEventaContext().on(electronCardWindowShown, ({ body }) => {
  if (!body)
    return
  side.value = body.side
  shown.value = body.shown
  // The system draws no frame of a window that others cover, so a fold never ends there.
  if (!body.shown && document.hidden)
    closeWindow()
}))

/**
 * The card has its layout while it waits. This read applies the `display: none` that ends the wait, so the unfold starts
 * from the folded panel. Without it, the browser animates from the whole card.
 */
function startFolded(panel: Element) {
  void (panel as HTMLElement).offsetHeight
}

function closeWindow() {
  // A card that folds before it unfolded has not asked for the next window yet.
  void prepareNext()
  close()
}

/** The pull of the hand on an edge or a corner, and where the hand pressed. */
const held = shallowRef<{ x: number, y: number, pull: NonNullable<CardWindowFit['pull']> }>()

const report = () => fit({ height: height.value, pull: held.value?.pull })

const live = useTemplateRef<HTMLElement>('live')
useResizeObserver(live, ([entry]) => {
  // A card that has folded has no layout.
  if (shown.value === false)
    return
  height.value = entry.contentRect.height
  void report()
})

onScopeDispose(defineInvokeHandler(getElectronEventaContext(), electronCardWindowDraw, async (card) => {
  await until(() => sessions.isReady).toBe(true)
  if (!await sessions.loadSession(card.home.sessionId))
    return false
  // The main window loads the conversation, and its messages reach this window after the answer.
  await until(() => sessions.getSessionMessagesIfLoaded(card.home.sessionId) !== undefined).toBe(true)
  await recipes.ready()
  await until(settled).toBe(true)
  cardWidth.value = card.width
  home.value = card.home
  await nextTick()
  if (!live.value || !bubble.value?.drawn)
    return false
  height.value = live.value.offsetHeight
  await report()
  // The reply can go while the window takes its size.
  return Boolean(bubble.value?.drawn)
}))

function hold(event: PointerEvent, direction: ResizeDirection) {
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
  const from = { x: window.screenX, y: window.screenY, width: window.outerWidth, height: window.outerHeight }
  held.value = { x: event.screenX, y: event.screenY, pull: { direction, from, deltaX: 0, deltaY: 0 } }
}

function pullByKey(direction: ResizeDirection, delta: WindowDelta) {
  void fit({ height: height.value, pull: { direction, ...delta } })
}

/** Screen positions stay valid while the window grows under the pointer. */
function follow(event: PointerEvent) {
  // A release can miss this window, for example over another window. A move with no button down ends the pull instead.
  if (event.buttons === 0)
    release()
  if (!held.value)
    return
  const { x, y, pull } = held.value
  held.value.pull = { ...pull, deltaX: event.screenX - x, deltaY: event.screenY - y }
  void report()
}

function release() {
  held.value = undefined
}

useEventListener(window, 'blur', release)

// Wayland lets no app place its windows, and a window that grows there keeps its top left corner. So only the sides
// across from this corner follow the hand.
const { state: isWayland } = useAsyncState(useElectronEventaInvoke(electronAppIsWayland), false)
const handles = computed((): ResizeDirection[] => isWayland.value ? ['s', 'e', 'se'] : ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'])
const edge = `${CARD_WINDOW_FRAME.side}px`
const corner = { width: `${CARD_WINDOW_FRAME.radius}px`, height: `${CARD_WINDOW_FRAME.radius}px` }
/** The names of the corners, which also take the arrow keys. An edge takes only the pointer. */
const cornerLabels = computed((): Partial<Record<ResizeDirection, string>> => ({
  ne: t('tamagotchi.stage.card-window.resize-corner.ne'),
  nw: t('tamagotchi.stage.card-window.resize-corner.nw'),
  se: t('tamagotchi.stage.card-window.resize-corner.se'),
  sw: t('tamagotchi.stage.card-window.resize-corner.sw'),
}))
/**
 * Each edge takes the space beside the card, except that the top edge leaves the bar for moving the window. A corner is
 * as large as the round corner of the panel, and comes after the edges, so it lies over their ends.
 */
const handleBoxes: Record<ResizeDirection, CSSProperties> = {
  n: { inset: '0 0 auto', height: '5px' },
  s: { inset: 'auto 0 0', height: edge },
  e: { inset: '0 0 0 auto', width: edge },
  w: { inset: '0 auto 0 0', width: edge },
  ne: { inset: '0 0 auto auto', ...corner, borderTopRightRadius: 'var(--panel-radius)' },
  nw: { inset: '0 auto auto 0', ...corner, borderTopLeftRadius: 'var(--panel-radius)' },
  se: { inset: 'auto 0 0 auto', ...corner, borderBottomRightRadius: 'var(--panel-radius)' },
  sw: { inset: 'auto auto 0 0', ...corner, borderBottomLeftRadius: 'var(--panel-radius)' },
}

// macOS draws native glass behind the panel. Other platforms have no glass, so the panel is solid there.
const nativeGlass = isElectronWindow(window) && window.platform === 'darwin'
useBackdropSurface(useTemplateRef<HTMLElement>('panel'))
</script>

<template>
  <Transition :name="side === 'left' ? 'card-fold-left' : 'card-fold-right'" @before-enter="startFolded" @after-enter="prepareNext()" @after-leave="closeWindow()">
    <div v-show="shown" :class="['absolute inset-0', shown === undefined ? 'invisible !block' : '']">
      <!-- The surface of the floating chat. The font, the text color, and the shadow color are those of a reply bubble. -->
      <div
        v-if="part"
        ref="panel"
        :class="[
          'card-panel', 'absolute inset-0 isolate overflow-hidden rounded-[var(--panel-radius)] drag-region',
          'font-cute break-words', 'text-primary-700 dark:text-primary-100', 'shadow-primary-200/50',
          nativeGlass ? 'bg-neutral-50/80 dark:bg-neutral-900/80' : 'bg-neutral-50 dark:bg-neutral-950',
        ]"
        :style="{ '--panel-radius': `${CARD_WINDOW_FRAME.radius}px` }"
      >
        <div
          :class="['flex items-center justify-end']"
          :style="{ height: `${CARD_WINDOW_FRAME.top}px`, paddingInline: `${CARD_WINDOW_FRAME.side}px` }"
        >
          <Tooltip :label="t('stage.chat.card-window.put-back')" side="bottom" variant="blurry">
            <button
              type="button"
              :aria-label="t('stage.chat.card-window.put-back')"
              :class="[
                'relative z-1 flex shrink-0 items-center justify-center rounded-full outline-none transition-colors',
                'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary-300',
                '[-webkit-app-region:no-drag]',
                dockItemClasses('blurry'),
              ]"
              :style="{ width: `${CARD_WINDOW_FRAME.button}px`, height: `${CARD_WINDOW_FRAME.button}px` }"
              @click="home && putBack(home)"
            >
              <span :class="['i-mingcute:back-2-line size-4']" aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
        <div
          :class="['absolute z-1 [-webkit-app-region:no-drag]']"
          :style="{ inset: `${CARD_WINDOW_FRAME.top}px ${CARD_WINDOW_FRAME.side}px ${CARD_WINDOW_FRAME.side}px` }"
        >
          <!-- A transform scales the card without a new layout, so no line breaks anew under the hand. During a pull, the
            card is a layer that the compositor scales. The window then waits less for each frame of its card. -->
          <div
            ref="live"
            :class="['grid grid-cols-[minmax(0,1fr)] origin-top-left', held ? 'will-change-transform' : '']"
            :style="{ width: `${cardWidth}px`, transform: `translateX(${inset}px) scale(${scale})` }"
          >
            <ChatBubblePart ref="bubble" :part="part" :place="home!" />
          </div>
        </div>
        <!-- The keys reach the button of the window and the card first. The handles lie under both of them. -->
        <component
          :is="cornerLabels[direction] ? 'button' : 'div'"
          v-for="direction in handles"
          :key="direction"
          :aria-label="cornerLabels[direction]"
          :class="[
            'absolute touch-none select-none outline-none [-webkit-app-region:no-drag]',
            'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary-300',
          ]"
          :style="{ ...handleBoxes[direction], cursor: `${direction}-resize` }"
          @pointerdown.left="hold($event, direction)"
          @pointermove="follow"
          @lostpointercapture="release"
          @keydown="handleArrowKey($event, (delta: WindowDelta) => pullByKey(direction, delta))"
        />
      </div>
    </div>
  </Transition>
</template>

<style scoped>
/*
 * The fold of the floating chat. The top edge and the far edge of the panel move into the corner beside the chat. They
 * cover or uncover the card, and the card keeps its place. The whole panel scales and fades toward the same corner.
 */
.card-fold-left-enter-active,
.card-fold-left-leave-active,
.card-fold-right-enter-active,
.card-fold-right-leave-active {
  transition:
    transform var(--window-fold),
    opacity var(--window-fold-duration) ease;
}

.card-fold-left-enter-active,
.card-fold-left-leave-active {
  transform-origin: bottom left;
}

.card-fold-right-enter-active,
.card-fold-right-leave-active {
  transform-origin: bottom right;
}

.card-fold-left-enter-from,
.card-fold-left-leave-to,
.card-fold-right-enter-from,
.card-fold-right-leave-to {
  transform: scale(var(--window-fold-scale));
  opacity: 0;
}

.card-fold-left-enter-active .card-panel,
.card-fold-left-leave-active .card-panel,
.card-fold-right-enter-active .card-panel,
.card-fold-right-leave-active .card-panel {
  transition: clip-path var(--window-fold);
}

.card-fold-left-enter-from .card-panel,
.card-fold-left-leave-to .card-panel {
  clip-path: inset(100% 100% 0 0 round var(--panel-radius));
}

.card-fold-right-enter-from .card-panel,
.card-fold-right-leave-to .card-panel {
  clip-path: inset(100% 0 0 100% round var(--panel-radius));
}

.card-fold-left-enter-to .card-panel,
.card-fold-left-leave-from .card-panel,
.card-fold-right-enter-to .card-panel,
.card-fold-right-leave-from .card-panel {
  clip-path: inset(0 0 0 0 round var(--panel-radius));
}

@media (prefers-reduced-motion: reduce) {
  .card-fold-left-enter-active,
  .card-fold-left-leave-active,
  .card-fold-right-enter-active,
  .card-fold-right-leave-active,
  .card-fold-left-enter-active .card-panel,
  .card-fold-left-leave-active .card-panel,
  .card-fold-right-enter-active .card-panel,
  .card-fold-right-leave-active .card-panel {
    transition: none;
  }
}
</style>

<route lang="yaml">
meta:
  layout: stage
</route>
