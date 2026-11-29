<script setup lang="ts">
import type { ResizeDirection } from '@proj-airi/electron-eventa'
import type { TooltipContentProps } from 'reka-ui'

import type { ChatFloatingState, ChatWindowPreferences } from '../../shared/eventa'
import type { ChatDockLayout } from '../composables/use-chat-dock-turn'

import { getElectronEventaContext, useElectronEventaInvoke, useElectronMouseAroundWindowBorder, useElectronMouseInElement } from '@proj-airi/electron-vueuse'
import { isElectronWindow } from '@proj-airi/stage-shared'
import { CharacterRail, ChatSessionsDrawer } from '@proj-airi/stage-ui/components'
import { useBackdropSurface } from '@proj-airi/stage-ui/composables/backdrop-surface'
import { useCharacterActivation } from '@proj-airi/stage-ui/composables/use-character-activation'
import { useDanmakuFeedExpiry } from '@proj-airi/stage-ui/composables/use-danmaku-feed-expiry'
import { useCharacterLastChatsStore } from '@proj-airi/stage-ui/stores/chat/character-last-chats'
import { useChatSessionStore } from '@proj-airi/stage-ui/stores/chat/session-store'
import { useSettings } from '@proj-airi/stage-ui/stores/settings'
import { Dock, DockButton, dockItemClasses, DockSeparator, Tooltip, TransitionBud } from '@proj-airi/ui'
import { refDebounced, useElementSize, useEventListener, useFocusWithin, useLocalStorage, useMutationObserver, usePreferredReducedMotion, useTimeoutFn } from '@vueuse/core'
import { animate, createSpring } from 'animejs'
import { storeToRefs } from 'pinia'
import { computed, nextTick, onMounted, onScopeDispose, shallowRef, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import ChatConversationButton from '../components/chat-window/chat-conversation-button.vue'
import ChatDanmakuFeedMenu from '../components/chat-window/chat-danmaku-feed-menu.vue'
import ChatMagnetEdge from '../components/chat-window/chat-magnet-edge.vue'
import ChatMoveGrip from '../components/chat-window/chat-move-grip.vue'
import ChatPinIcon from '../components/chat-window/chat-pin-icon.vue'
import ChatSpeechMuteButton from '../components/chat-window/chat-speech-mute-button.vue'
import ChatWindowStyleMenu from '../components/chat-window/chat-window-style-menu.vue'
import InteractiveArea from '../components/InteractiveArea.vue'
import WindowResizeBorder from '../components/window-resize-border.vue'

import {
  electronChatFloatingContentHidden,
  electronChatFloatingFold,
  electronChatFloatingGetState,
  electronChatFloatingMoveEnd,
  electronChatFloatingMoveTo,
  electronChatFloatingResizeBy,
  electronChatFloatingStateChanged,
  electronChatWindowSetPreferences,
  electronOpenSettings,
} from '../../shared/eventa'
import { useChatDockTurn } from '../composables/use-chat-dock-turn'
import { useChatDraftHandover } from '../composables/use-chat-draft-handover'
import { dismissOverlays, useChatFloatingClickThrough } from '../composables/use-chat-floating-click-through'
import { useChatMagnet } from '../composables/use-chat-magnet'
import { useChatShell } from '../composables/use-chat-shell'
import { useSwipeBack } from '../composables/use-swipe-back'
import { useControlsIslandStore } from '../stores/controls-island'

const panel = useTemplateRef<HTMLElement>('panel')
const panelSurface = useTemplateRef<HTMLElement>('panel-surface')
const column = useTemplateRef<HTMLElement>('column')
const windowIsland = useTemplateRef<HTMLElement>('window-island')

const { t } = useI18n()
/**
 * The panel has two levels: the conversations of the character on the stage, and the open conversation. The list
 * pushes in from the start. A conversation that the list opens pushes back in from the end.
 */
const listOpen = shallowRef(false)
const listLevel = useTemplateRef<HTMLElement>('list-level')
// The list takes the focus when it opens, so Escape reaches the content. The button that opened it is often in the
// conversation, which turns inert and drops the focus to the page.
watch(listOpen, async (open) => {
  await nextTick()
  if (open && !listLevel.value?.contains(document.activeElement))
    listLevel.value?.focus({ preventScroll: true })
})
const interactiveArea = useTemplateRef<InstanceType<typeof InteractiveArea>>('interactive-area')

// Folded until the main process answers, so the first unfold plays the same
// animation as every later one.
const state = shallowRef<ChatFloatingState>({ placement: 'attached', danmaku: false, side: 'left', resizeEdges: [], folded: true, pinned: false })
const getState = useElectronEventaInvoke(electronChatFloatingGetState)
const reportContentHidden = useElectronEventaInvoke(electronChatFloatingContentHidden)
const resizeBy = useElectronEventaInvoke(electronChatFloatingResizeBy)
const moveTo = useElectronEventaInvoke(electronChatFloatingMoveTo)
const endMove = useElectronEventaInvoke(electronChatFloatingMoveEnd)
const foldChat = useElectronEventaInvoke(electronChatFloatingFold)
const openSettings = useElectronEventaInvoke(electronOpenSettings)
const setPreferences = useElectronEventaInvoke(electronChatWindowSetPreferences)

// The main process can emit before this page mounts, so the first state comes
// from the invoke and later ones from the event.
const stopStateChanged = getElectronEventaContext().on(electronChatFloatingStateChanged, (event) => {
  if (event?.body)
    state.value = event.body
})
onScopeDispose(stopStateChanged)
onMounted(async () => {
  state.value = await getState()
})

useChatDraftHandover(interactiveArea)

const attached = computed(() => state.value.placement === 'attached')
const magnet = useChatMagnet()
/** Whether the grip moves the chat now. */
const moving = shallowRef(false)
const movingLately = refDebounced(moving, 250)
// The content stays mounted while it is hidden, so a fold keeps the unsent
// draft, attachments and reply target.
const contentShown = computed(() => !state.value.folded)
// The character stands on the other side of the chat, and the chat folds
// toward it. The dock, the window buttons, and the characters sit on the
// other side.
const characterOnLeft = computed(() => state.value.side === 'right')
const reducedMotion = usePreferredReducedMotion()

const dockInstance = useTemplateRef<InstanceType<typeof Dock>>('dock')
const dockElement = computed<HTMLElement | undefined>(() => dockInstance.value?.$el)
const { height: dockHeight } = useElementSize(dockElement, undefined, { box: 'border-box' })
const islandInstance = useTemplateRef<InstanceType<typeof Dock>>('chat-island')
const conversationIsland = useTemplateRef<InstanceType<typeof Dock>>('conversation-island')
const dockStage = useTemplateRef<HTMLElement>('dock-stage')
const dockPill = useTemplateRef<HTMLElement>('dock-pill')
const shell = useChatShell({
  surface: () => panelSurface.value,
  column: () => column.value,
  content: () => panel.value,
  columnOnRight: () => characterOnLeft.value,
  history: () => interactiveArea.value?.historyLayer?.querySelector<HTMLElement>('.chat-history-list') ?? null,
  composer: () => interactiveArea.value?.composerLayer ?? null,
})
const shellMoving = shell.moving
// The message feed has no panel behind it, so a dock across the top would hang in the air. An attached feed stands
// its dock up along the side of the character instead. A free chat has no character beside it.

// A change of the layout turns the buttons. The dock holds the grip, so it stays as it is until a drag has ended.
const { layout: dockLayout, standIn: dockStandIn, open: dockOpenInTurn } = useChatDockTurn({
  wanted: () => moving.value ? undefined : { feed: state.value.danmaku, vertical: attached.value, onLeft: characterOnLeft.value },
  visible: () => contentShown.value && !listOpen.value && reducedMotion.value !== 'reduce',
  dock: layout => layout.feed ? dockElement.value : islandInstance.value?.$el as HTMLElement | undefined,
  pill: () => dockPill.value,
  stage: () => dockStage.value,
  items: turningItems,
  surface: layout => layout.feed ? undefined : conversationIsland.value?.$el as HTMLElement | undefined,
  bar: dockBarBox,
  measure: async (dock) => {
    dockHeight.value = dock.offsetHeight
    await nextTick()
  },
  shell,
  onTurned: hitTestAfterTurn,
})
/** Whether the page shows the message feed. It follows the saved choice through the turn of the buttons. */
const danmaku = computed(() => dockLayout.value.feed)
// The message feed has no glass and no fill. Its messages float over the
// desktop, so a feed that fades out leaves nothing behind. Its list of
// conversations shows on the panel, with the window buttons and the
// characters beside it.
const panelShown = computed(() => !danmaku.value || listOpen.value)
/** Whether the fill of the panel and the column are on screen, also while they leave for the message feed. */
const shellShown = computed(() => panelShown.value || shellMoving.value)
useBackdropSurface(panelSurface)
useBackdropSurface(windowIsland, { enabled: shellShown })
// The window draws native glass only on macOS. See `services/electron/window-backdrop.ts`.
const nativeGlass = isElectronWindow(window) && window.platform === 'darwin'
const glassBackdrop = computed(() => nativeGlass && !danmaku.value)
// The danmaku feed starts with its composer folded, because it is mostly read.
const composerFolded = useLocalStorage('chat-window/danmaku/composer-folded', true)
// Fade on hover, which the main window's controls island switches, turns the
// folded danmaku feed passive: the history only follows new messages, and it
// fades out and passes clicks through under the cursor. The header and the
// composer tab stay in control, and an unfolded composer pauses all of this.
const { fadeOnHoverEnabled } = storeToRefs(useControlsIslandStore())
const passiveFeed = computed(() => danmaku.value && fadeOnHoverEnabled.value && composerFolded.value)
// The cursor comes from the main process, because a click-through window
// gets no mouse events.
const { isOutside: cursorOutsideHistory } = useElectronMouseInElement(useTemplateRef<HTMLElement>('feed-area'))
// The folded danmaku feed hides read messages. They come back while the
// cursor is over the feed, like notifications, and while the composer is
// unfolded, so the history stays in reach. A passive feed fades out under
// the cursor instead, so there the cursor does not bring them back.
const expireMessages = computed(() => composerFolded.value && (passiveFeed.value || cursorOutsideHistory.value))
const expiredBefore = useDanmakuFeedExpiry(danmaku, expireMessages)
const { hitTest } = useChatFloatingClickThrough({
  pinned: () => state.value.pinned,
  passiveArea: () => passiveFeed.value ? interactiveArea.value?.historyLayer : undefined,
})
// Menus and dialogs close as the content hides, so they neither stay on
// screen during the fold nor come back with the next unfold.
watch(contentShown, (shown) => {
  if (!shown)
    void dismissOverlays()
})

// NOTICE:
// Activation puts back the focus from before. Else the first dock button shows a focus ring and tooltip.
// On macOS, `attachToMain` changes the parent window on focus and blur, and Chromium then focuses that button.
// Measured with Electron 43.8.4.
// Removal condition: Electron keeps the focus across a parent change.
let focusedBeforeBlur = document.activeElement
// The focus comes back with its focus ring only if it had one, as after the Tab key. `:focus-visible` stops matching
// once the window blurs, so the focus ring is read when the focus arrives.
let focusRing = false
let focusRingBeforeBlur = false
useEventListener(document, 'focusin', event => focusRing = event.target instanceof Element && event.target.matches(':focus-visible'), { capture: true })
useEventListener(window, 'blur', () => {
  focusedBeforeBlur = document.activeElement
  focusRingBeforeBlur = focusRing
})
useEventListener(window, 'focus', () => {
  const focused = document.activeElement
  if (focused === focusedBeforeBlur)
    return
  if (focusedBeforeBlur instanceof HTMLElement && focusedBeforeBlur !== document.body && focusedBeforeBlur.isConnected)
    focusedBeforeBlur.focus({ preventScroll: true, focusVisible: focusRingBeforeBlur })
  else if (focused instanceof HTMLElement)
    focused.blur()
})

// The column slides over the panel when the chat goes to the other side of the character. Only that change moves: the
// message feed takes the column away at once, and a resize moves it with the edge.
const columnSliding = shallowRef(false)
const { start: endColumnSlide } = useTimeoutFn(() => {
  columnSliding.value = false
  hitTest()
}, 340, { immediate: false })
// The transition must be there in the same frame as the new side.
watch(characterOnLeft, () => {
  columnSliding.value = true
  endColumnSlide()
}, { flush: 'sync' })
const columnSlideClasses = computed(() => columnSliding.value ? 'transition-[left,transform] duration-340 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none' : '')
/** The tooltips of the column of the window buttons and the characters open toward the panel. */
const columnTooltipSide = computed(() => characterOnLeft.value ? 'left' : 'right')

function savePreference(changes: Partial<ChatWindowPreferences>) {
  void setPreferences(changes).catch(error => console.error('[chat-floating] Failed to save the chat preferences:', error))
}

// A dock that stands up opens out of its bar with the spring that `TransitionBud` gives its island.
const ISLAND_SPRING = createSpring({ bounce: 0.45, duration: 520 })

const verticalDock = computed(() => danmaku.value && dockLayout.value.vertical)
/** The room across the top that the islands of the panel take, in pixels. The messages pass under them. */
const ISLAND_ROOM = 52
/**
 * Where the message feed starts to show messages, in pixels from the top. Nothing is behind a dock across the top, so no
 * message shows there.
 */
const feedTop = computed(() => verticalDock.value ? 12 : 48)
/** Whether the character is on the left of the dock. It follows the dock, which waits for the end of a drag. */
const dockMirrored = computed(() => dockLayout.value.onLeft)

// A dock that stands up rests as a narrow bar, as the home indicator of a phone, and opens when the cursor reaches the
// bar. The zone around it is transparent, so the page lets clicks through there. The main process reports where the
// cursor is.
const dockZone = useTemplateRef<HTMLElement>('dock-zone')
const { isOutside: cursorAwayFromDock } = useElectronMouseInElement(dockZone)
const cursorNearDock = shallowRef(false)
// The dock waits a moment before it closes, so a cursor that slips off its edge does not make it flicker.
const cursorNearDockLately = refDebounced(cursorNearDock, 400)
const { focused: focusInDock } = useFocusWithin(dockZone)
// Only keyboard focus keeps the dock open. A click leaves the focus on its button, and the dock still closes when the
// cursor leaves. The last input decides, as for `:focus-visible`. It is reactive, so a later click lets the dock close.
const keyboardInput = shallowRef(false)
useEventListener(window, 'keydown', () => keyboardInput.value = true, { capture: true, passive: true })
useEventListener(window, 'pointerdown', () => keyboardInput.value = false, { capture: true, passive: true })
const dockFocused = computed(() => focusInDock.value && keyboardInput.value)
// A menu of the dock opens over the page, away from the dock. The dock stays open while the trigger of a menu is open.
// The trigger tells it by `aria-expanded`. Its `data-state` can be the state of its tooltip.
const dockMenuOpen = shallowRef(false)
useMutationObserver(dockZone, () => {
  dockMenuOpen.value = dockZone.value?.querySelector('[aria-expanded="true"]') != null
}, { subtree: true, attributes: true, attributeFilter: ['aria-expanded'] })
// A turn takes the dock away from under the cursor, so the dock that stands up rests at once.
const dockTurned = shallowRef(false)
watch(dockLayout, () => {
  cursorNearDock.value = false
  dockTurned.value = true
}, { flush: 'sync' })
watch(cursorNearDock, (near) => {
  if (near)
    dockTurned.value = false
})
const dockOpen = computed(() => {
  if (dockOpenInTurn.value !== undefined)
    return dockOpenInTurn.value
  return !verticalDock.value || cursorNearDock.value || (cursorNearDockLately.value && !dockTurned.value) || dockFocused.value || dockMenuOpen.value || moving.value
})
// The tooltips of the dock open into the window: below a dock that lies along the top, and beside a dock that stands
// up at the side of the character.
const dockTooltipSide = computed<TooltipContentProps['side']>(() => {
  if (!verticalDock.value)
    return 'bottom'
  return dockMirrored.value ? 'right' : 'left'
})
/** Opens a page of the character settings. */
function openCharacterPage(route: string) {
  void openSettings({ route })
}

/**
 * The buttons of the island of the window: 52px squares 2px inside it, 2px less round than the island. The island meets
 * the window edge, which would cut a focus ring around a button, so the ring lies inside the button.
 */
const windowButtonClasses = [
  'size-13 shrink-0 flex items-center justify-center rounded-[18px] outline-none transition-colors',
  'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary-300',
]

/** A button of the window. The window island and the dock of the message feed show the same definition. */
interface WindowControl {
  /** The icon class. The pin draws its own icon. */
  icon?: string
  label: string
  /** The state of a toggle. A plain action has none. */
  pressed?: boolean
}

const foldControl = computed<WindowControl>(() => ({ icon: 'i-lucide:minimize-2', label: t('tamagotchi.stage.chat-window.fold') }))
const pinControl = computed<WindowControl>(() => ({
  label: attached.value ? t('tamagotchi.stage.chat-window.pin-chat-and-character') : t('tamagotchi.stage.chat-window.pin-chat'),
  pressed: state.value.pinned,
}))
const danmakuControl = computed<WindowControl>(() => ({ icon: 'i-mingcute:subtitle-line', label: t('tamagotchi.stage.chat-window.danmaku'), pressed: danmaku.value }))
/** The buttons of the window island, in their order. The grip follows them. */
const islandControls = computed(() => [
  { key: 'fold', control: foldControl.value, run: () => void foldChat() },
  { key: 'pin', control: pinControl.value, run: togglePinned },
])

const { activateCharacter } = useCharacterActivation()
const chatSession = useChatSessionStore()
const { sessionMetas, index: sessionIndex } = storeToRefs(chatSession)
const { lastChatOf, remember } = useCharacterLastChatsStore()

/**
 * Whether a pick of a character opens a chat. A chat that the user deleted or archived since, the hidden chat of a
 * background task, and a chat that no longer has the character as a member, for example after a sync, do not open.
 */
function opensOnPick(sessionId: string | undefined, characterId: string): sessionId is string {
  const meta = sessionId ? sessionMetas.value[sessionId] : undefined
  return !!meta && !meta.hidden && meta.archivedAt === undefined && chatSession.characterMembersOf(meta.sessionId).includes(characterId)
}

/** The number of the latest pick on the rail. A pick that a newer one overtakes selects no chat. */
let latestPick = 0

/**
 * Puts a character of the rail on the stage, with or without a chat, so the user can talk to it by voice at once. The
 * list then shows its conversations, so the user can pick one.
 *
 * The chat that the user leaves becomes the last chat of its character. The pick opens the last chat of the picked
 * character, else the chat that the character opens, else a new chat. See `useCharacterLastChatsStore`. Every pick
 * opens a chat, because opening a chat activates its character, and of quick selections only the last one activates.
 * Before the chats are ready, the pick only activates the character.
 */
async function selectCharacter(characterId: string) {
  listOpen.value = true
  const pick = ++latestPick
  await remember(chatSession.activeSessionId)
  const chatId = [await lastChatOf(characterId), sessionIndex.value?.characters[characterId]?.activeSessionId]
    .find(sessionId => opensOnPick(sessionId, characterId))
    ?? await chatSession.ensureCharacterSession(characterId).catch(() => undefined)
  // A newer pick started while this one looked for its chat. The newer pick decides the chat and the character.
  if (pick !== latestPick)
    return
  if (chatId)
    await chatSession.setActiveSession(chatId)
  else
    await activateCharacter(characterId)
}

const chatLevel = useTemplateRef<HTMLElement>('chat-level')
// A swipe to the right goes back from the conversation to the list. The message feed is transparent, so it has no swipe.
const { progress: backProgress, tracking: swipingBack } = useSwipeBack({
  level: chatLevel,
  enabled: () => !danmaku.value && !listOpen.value,
  onBack: () => {
    listOpen.value = true
  },
})

/** The buttons that a layout shows. The panel has that of the conversation in an island of its own. */
function turningItems({ feed }: ChatDockLayout) {
  const groups = feed ? [dockElement.value] : [conversationIsland.value?.$el, islandInstance.value?.$el]
  return groups.flatMap(group => group instanceof HTMLElement ? dockItems(group) : [])
}

/** The turn of the buttons changes what is painted under a still cursor. */
function hitTestAfterTurn() {
  hitTest()
}

// The panel and the column beside the message feed change what is painted under a still cursor.
watch(panelShown, async () => {
  await nextTick()
  hitTest()
})

const feedDockInstance = useTemplateRef<InstanceType<typeof Dock>>('feed-dock')
// The danmaku feed has no panel glass, so its docks float over the desktop with glass of their own.
useBackdropSurface(dockElement, { enabled: danmaku })
useBackdropSurface(dockPill)
useBackdropSurface(computed(() => feedDockInstance.value?.$el as HTMLElement | undefined), { enabled: danmaku })

/** The padding of the zone along a dock that stands up, in pixels. It matches the `py-4` of the zone. */
const DOCK_ZONE_PADDING = 16
// A dock that stands up centers on the dock alone. The island below it only makes the zone longer, so the dock does
// not move when the island buds off or goes back.
const verticalDockZoneStyle = computed(() => ({ transform: `translateY(${-(DOCK_ZONE_PADDING + dockHeight.value / 2)}px)` }))
/**
 * The bar of a closed dock: 8px wide and 56px tall, at the middle of the dock, on its side of the window edge.
 * The dock stands 10px from the edge, just past the hover scrollbar, so the bar sits between the scrollbar and the messages.
 */
const DOCK_BAR = { width: 8, height: 56, edgeInset: 0 }
/**
 * The clip of an open dock. It reaches 4px past the dock, so the focus ring of a button is not cut. The ring is 2px
 * wide and 2px from the button, and the button is 2px inside the dock.
 */
const DOCK_OPEN_CLIP = 'inset(-4px -4px -4px -4px round 999px)'

/** Where the bar of a closed dock sits in the dock, in pixels from its top left corner. */
function dockBarBox(dock: HTMLElement) {
  const top = (dock.offsetHeight - DOCK_BAR.height) / 2
  const left = dockMirrored.value ? DOCK_BAR.edgeInset : dock.offsetWidth - DOCK_BAR.edgeInset - DOCK_BAR.width
  return { top, left, width: DOCK_BAR.width, height: DOCK_BAR.height }
}

/** The clip that leaves only the bar of the dock. */
function dockBarClip(dock: HTMLElement) {
  const bar = dockBarBox(dock)
  const right = dock.offsetWidth - bar.left - bar.width
  const bottom = dock.offsetHeight - bar.top - bar.height
  return `inset(${bar.top}px ${right}px ${bottom}px ${bar.left}px round 999px)`
}

// A closed dock opens only on its bar. The zone around the bar reaches over the edge of the messages, for example over
// the actions button of a message, and an open dock slides the messages aside. An open dock stays open in the whole
// zone, so the cursor can move from the bar onto the items and the island, and come back from one of its menus.
const { elementX: cursorInDockX, elementY: cursorInDockY } = useElectronMouseInElement(dockElement)
const cursorOnDockBar = computed(() => {
  const dock = dockElement.value
  if (!dock)
    return false
  const bar = dockBarBox(dock)
  return cursorInDockX.value >= bar.left && cursorInDockX.value <= bar.left + bar.width
    && cursorInDockY.value >= bar.top && cursorInDockY.value <= bar.top + bar.height
})
watch([cursorOnDockBar, cursorAwayFromDock], ([onBar, away]) => {
  if (away)
    cursorNearDock.value = false
  else if (onBar || dockOpen.value)
    cursorNearDock.value = true
})

/** The items of the dock in their order along it: the buttons, the separator, and the buttons of the group. */
function dockItems(dock: HTMLElement) {
  return [...dock.children].flatMap(child => child.tagName === 'DIV' && child.childElementCount > 0 ? [...child.children] : [child]) as HTMLElement[]
}

let dockAnimations: Array<ReturnType<typeof animate>> = []

/**
 * Turns the dock into its bar and back. The bar is the dock itself under a clip, so opening grows the same white shape
 * out of the bar, and the items fade in together once the shape is nearly open. They do not move, so the column stays
 * straight. Closing fades the items first and then draws the shape back into the bar.
 *
 * The window lets clicks through where nothing is painted, and it checks that again only when the cursor moves. The
 * dock changes what is painted under a still cursor, so each change checks again once it is done. Closing removes the
 * dock from under the cursor, so the window lets clicks through there at once.
 *
 * The bar sits on the side of the dock toward the character, so a switch of the attached side moves it too.
 *
 * The content hides while the chat folds or moves, and a hidden dock has no size, so its bar has no place. The dock
 * takes its state once it shows and has its size again.
 */
watch([verticalDock, dockOpen, dockMirrored, dockHeight], async ([vertical, open, onLeft, height], previous) => {
  await nextTick()
  const dock = dockElement.value
  if (!dock)
    return
  dockAnimations.forEach(animation => animation.pause())
  dockAnimations = []
  const items = dockItems(dock)
  // A dock across the top has no bar.
  if (!vertical) {
    dock.style.removeProperty('clip-path')
    items.forEach((item) => {
      item.style.removeProperty('opacity')
      item.style.removeProperty('transform')
    })
    return
  }
  // The items never move. A transform left by an animation that stopped early would shift them.
  items.forEach(item => item.style.removeProperty('transform'))
  if (!height)
    return
  const target = open ? DOCK_OPEN_CLIP : dockBarClip(dock)
  // A dock that only now stands up or shows, a dock that changes sides or size, or a reduced motion takes the state at
  // once.
  if (!previous?.[0] || previous[2] !== onLeft || previous[3] !== height || reducedMotion.value === 'reduce') {
    dock.style.clipPath = target
    items.forEach(item => item.style.opacity = open ? '' : '0')
    hitTest({ removed: !open })
    return
  }
  const from = dock.style.clipPath || DOCK_OPEN_CLIP
  if (open) {
    // The buttons take clicks once they show, before the spring of the shape settles.
    dockAnimations.push(animate(dock, { clipPath: [from, target], ease: ISLAND_SPRING, onComplete: () => hitTest() }))
    dockAnimations.push(animate(items, { opacity: [0, 1], duration: 160, delay: 120, ease: 'outQuad', onComplete: () => hitTest() }))
  }
  else {
    dockAnimations.push(animate(items, { opacity: 0, duration: 100, ease: 'inQuad' }))
    dockAnimations.push(animate(dock, { clipPath: [from, target], duration: 300, delay: 60, ease: 'inOutQuad', onComplete: () => hitTest({ removed: true }) }))
  }
}, { immediate: true })

function toggleDanmaku() {
  savePreference({ danmaku: !state.value.danmaku })
}

// An attached chat takes the pin of the main window, so its pin button pins
// the main window, through the setting that the Controls Island pin also
// changes. A free chat has a pin of its own.
const { alwaysOnTop } = storeToRefs(useSettings())
function togglePinned() {
  if (attached.value)
    alwaysOnTop.value = !state.value.pinned
  else
    savePreference({ pinned: !state.value.pinned })
}

// The edges flash while the cursor is near one that resizes the chat, like
// the edges of the main window.
const {
  nearTop,
  nearBottom,
  nearLeft,
  nearRight,
} = useElectronMouseAroundWindowBorder({ threshold: 10 })
const nearResizeEdge = computed(() => {
  // A fast drag leaves the window behind, so the cursor reaches its edges without a resize in mind.
  if (moving.value || movingLately.value)
    return false
  const edges = state.value.resizeEdges
  return (edges.includes('n') && nearTop.value)
    || (edges.includes('s') && nearBottom.value)
    || (edges.includes('w') && nearLeft.value)
    || (edges.includes('e') && nearRight.value)
})
const nearResizeEdgeFor250Ms = refDebounced(nearResizeEdge, 250)

/** The width of the resize band along an edge, in pixels. It matches the `w-[5px]` and `h-[5px]` of the bands below. */
const RESIZE_BAND = 5
// The history keeps its scrollbar clear of the band along the right edge, where the panel reaches that edge.
const rightResizeBand = computed(() => state.value.resizeEdges.includes('e') && (!panelShown.value || !characterOnLeft.value) ? RESIZE_BAND : undefined)
/** Where each resize handle sits: a band along each edge, and a square in each corner, over the bands. */
const resizeHandleClasses: Record<ResizeDirection, string[]> = {
  n: ['left-[5px] right-[5px] top-0 h-[5px]', 'cursor-n-resize'],
  s: ['left-[5px] right-[5px] bottom-0 h-[5px]', 'cursor-s-resize'],
  e: ['top-[5px] bottom-[5px] right-0 w-[5px]', 'cursor-e-resize'],
  w: ['top-[5px] bottom-[5px] left-0 w-[5px]', 'cursor-w-resize'],
  ne: ['right-0 top-0 size-[10px]', 'cursor-ne-resize'],
  nw: ['left-0 top-0 size-[10px]', 'cursor-nw-resize'],
  se: ['right-0 bottom-0 size-[10px]', 'cursor-se-resize'],
  sw: ['left-0 bottom-0 size-[10px]', 'cursor-sw-resize'],
}
/** The handles of the chat, the edges first, so a corner sits over the ends of its two edges. */
const resizeHandles = computed(() => [...state.value.resizeEdges].sort((a, b) => a.length - b.length))

type ResizeCorner = Extract<ResizeDirection, 'ne' | 'nw' | 'se' | 'sw'>

function isResizeCorner(direction: ResizeDirection): direction is ResizeCorner {
  return direction.length === 2
}

// A corner moves both edges that meet there, so the corners also resize from
// the keyboard, and each one names its corner.
const resizeCornerLabels = computed<Record<ResizeCorner, string>>(() => ({
  ne: t('tamagotchi.stage.chat-window.resize-corner.ne'),
  nw: t('tamagotchi.stage.chat-window.resize-corner.nw'),
  se: t('tamagotchi.stage.chat-window.resize-corner.se'),
  sw: t('tamagotchi.stage.chat-window.resize-corner.sw'),
}))

interface WindowDelta {
  deltaX: number
  deltaY: number
}

/**
 * A press on a resize handle or the drag handle, in screen pixels, which stay
 * valid while the window moves under the pointer. Pointer capture sends the
 * moves to the pressed element even when the window lags behind the pointer.
 */
interface HeldPointer {
  /** The pressed handle, which holds the pointer capture. */
  element: HTMLElement
  /** The edge or the corner that a resize handle moves. The drag handle has none. */
  direction?: ResizeDirection
  pointerId: number
  pressX: number
  pressY: number
  /** Window position when the press started. */
  windowX: number
  windowY: number
  /** Pointer movement already sent as resize steps. */
  resizedX: number
  resizedY: number
}

/** `undefined` when no handle is held. */
let heldPointer: HeldPointer | undefined

function holdPointer(event: PointerEvent, direction?: ResizeDirection) {
  const element = event.currentTarget as HTMLElement
  element.setPointerCapture(event.pointerId)
  heldPointer = {
    element,
    direction,
    pointerId: event.pointerId,
    pressX: event.screenX,
    pressY: event.screenY,
    windowX: window.screenX,
    windowY: window.screenY,
    resizedX: 0,
    resizedY: 0,
  }
  moving.value = !direction
}

/** Sends the pointer movement since the last step to the main process, which resizes the window. */
function resizeWithHeldPointer(event: PointerEvent) {
  const held = pointerStillHeld(event)
  if (!held?.direction)
    return

  // Whole pixels only; the rounding remainder carries into the next step.
  const deltaX = Math.round(event.screenX - held.pressX) - held.resizedX
  const deltaY = Math.round(event.screenY - held.pressY) - held.resizedY
  if (deltaX === 0 && deltaY === 0)
    return

  held.resizedX += deltaX
  held.resizedY += deltaY
  void resizeBy({ deltaX, deltaY, direction: held.direction })
}

/**
 * Asks for the window position that the pointer movement since the press
 * gives. It is measured from the press, not from the window: a screen edge
 * can stop the window, and a drag that goes on must still reach the next
 * display.
 */
function moveWithHeldPointer(event: PointerEvent) {
  const held = pointerStillHeld(event)
  if (!held)
    return

  void moveTo({
    x: Math.round(held.windowX + event.screenX - held.pressX),
    y: Math.round(held.windowY + event.screenY - held.pressY),
  })
}

// Capture ends on release, cancel or removal of the element alike. A hold
// that ends without them gives the capture back here.
function releasePointer() {
  if (heldPointer?.element.hasPointerCapture(heldPointer.pointerId))
    heldPointer.element.releasePointerCapture(heldPointer.pointerId)
  const moved = heldPointer !== undefined && !heldPointer.direction
  heldPointer = undefined
  if (moved) {
    moving.value = false
    void endMove()
  }
}

/**
 * The held press, or `undefined` once the buttons are up.
 *
 * A release can miss this window, for example while another window takes the
 * pointer. A resize handle would then stay held, and the mouse moves that
 * reach this window while the main window is dragged would resize the chat. A
 * move with no button down ends the hold instead.
 */
function pointerStillHeld(event: PointerEvent) {
  if (heldPointer && event.buttons === 0)
    releasePointer()
  return heldPointer
}

// A window that loses focus has no press left in it.
useEventListener(window, 'blur', releasePointer)

/** Keyboard step for the drag handle and the resize corners, in screen pixels. */
const keyboardStep = 16

/** Moves or resizes the window from the arrow keys, as a pointer drag would. */
function handleArrowKey(event: KeyboardEvent, applyDelta: (delta: WindowDelta) => unknown) {
  const step = event.shiftKey ? keyboardStep * 4 : keyboardStep
  const deltas: Record<string, WindowDelta> = {
    ArrowLeft: { deltaX: -step, deltaY: 0 },
    ArrowRight: { deltaX: step, deltaY: 0 },
    ArrowUp: { deltaX: 0, deltaY: -step },
    ArrowDown: { deltaX: 0, deltaY: step },
  }
  const delta = deltas[event.key]
  if (!delta)
    return

  event.preventDefault()
  void applyDelta(delta)
}

/**
 * Where the arrow keys put the window. An attached window resists, so the presses add up here, and enough of them take
 * it off. A pause ends the move, as the release of the pointer ends a drag.
 */
let keyboardPosition: { x: number, y: number } | undefined
const { start: endKeyboardMove } = useTimeoutFn(() => {
  keyboardPosition = undefined
  moving.value = false
  void endMove()
}, 500, { immediate: false })

function moveByKeyboard(delta: WindowDelta) {
  const from = keyboardPosition ?? { x: window.screenX, y: window.screenY }
  keyboardPosition = { x: from.x + delta.deltaX, y: from.y + delta.deltaY }
  moving.value = true
  endKeyboardMove()
  return moveTo(keyboardPosition)
}

/** The listeners of the grip, in the window island or in the dock: a drag or the arrow keys move the window. */
const gripListeners = {
  pointerdown: (event: PointerEvent) => holdPointer(event),
  pointermove: moveWithHeldPointer,
  lostpointercapture: releasePointer,
  keydown: (event: KeyboardEvent) => handleArrowKey(event, moveByKeyboard),
}
</script>

<template>
  <div
    :class="['relative h-full w-full']"
  >
    <Transition
      :name="characterOnLeft ? 'chat-floating-fold-left' : 'chat-floating-fold-right'"
      @after-enter="hitTest()"
      @after-leave="reportContentHidden()"
    >
      <!--
        The column of the window buttons and the characters stands on the side away from the character, beside the panel.
        It slides over the panel to the other side. The message feed has no panel and no column, until its list opens.
        The fill of the panel is a layer of its own, so it can leave for the feed while the messages stay.
        While the list is open, Escape that the list does not use goes back to the conversation, also from the column.
      -->
      <div
        v-show="contentShown"
        :class="['absolute inset-0', shellMoving ? 'chat-shell-moving' : '']"
        @keydown.esc="listOpen = false"
      >
        <!--
          The islands of the column are as wide as the rail of the characters. The window buttons are icons, so they fill
          their island as the buttons of a `Dock` do: 52px squares 2px inside it. The rail holds avatars, which are
          heavier, so it leaves them room. Both islands are rounded rectangles with 20px corners.
        -->
        <div
          ref="panel-surface"
          :class="[
            'chat-panel',
            'absolute inset-y-0 left-16 right-0 rounded-[28px]',
            characterOnLeft ? '-translate-x-16' : '',
            columnSlideClasses,
            // macOS draws native glass behind this fill. Other platforms have no glass, so the same 80% fill shows the desktop.
            nativeGlass ? 'bg-white/80 dark:bg-neutral-900/80' : 'bg-neutral-50 dark:bg-neutral-950',
            shellShown ? '' : 'invisible',
          ]"
        />
        <div
          v-if="shellShown"
          ref="column"
          :class="[
            'chat-column',
            'absolute inset-y-0 z-1 w-14 flex flex-col gap-2',
            characterOnLeft ? 'left-[calc(100%-3.5rem)]' : 'left-0',
            columnSlideClasses,
          ]"
        >
          <div
            ref="window-island"
            :class="[
              'flex shrink-0 flex-col items-center rounded-[20px] p-0.5',
              // The surface of a blurry `Dock`. It meets the window edge, which would cut a shadow, so it has none, as the panel.
              'bg-neutral-50/80 backdrop-blur-[12px] dark:bg-neutral-800/70',
            ]"
          >
            <Tooltip v-for="item in islandControls" :key="item.key" :label="item.control.label" :side="columnTooltipSide" variant="blurry">
              <button
                type="button"
                :aria-label="item.control.label"
                :aria-pressed="item.control.pressed"
                :class="[windowButtonClasses, dockItemClasses('blurry', item.control.pressed)]"
                @click="item.run"
              >
                <ChatPinIcon v-if="item.key === 'pin'" :together="attached" :pressed="item.control.pressed" :class="['size-5']" />
                <div v-else :class="[item.control.icon, 'size-5']" />
              </button>
            </Tooltip>
            <!-- The grip sits at the end of the island that faces into the window, as the grip of the Controls Island. -->
            <ChatMoveGrip variant="island" :tooltip-side="columnTooltipSide" v-on="gripListeners" />
          </div>
          <!-- A pick puts the character on the stage at once, and the list shows its conversations. -->
          <CharacterRail
            variant="island"
            :tooltip-side="columnTooltipSide"
            :class="['min-h-0 flex-1']"
            editable
            @select="selectCharacter"
            @edit="characterId => openCharacterPage(`/settings/airi-card/${encodeURIComponent(characterId)}`)"
            @manage="openCharacterPage('/settings/airi-card')"
          />
        </div>

        <div
          ref="panel"
          :data-takes-pointer="panelShown || undefined"
          :class="[
            'chat-panel',
            'absolute inset-y-0 right-0 overflow-hidden rounded-[28px]',
            panelShown ? 'left-16' : 'left-0',
            panelShown && characterOnLeft ? '-translate-x-16' : '',
            columnSlideClasses,
          ]"
        >
          <!--
            The list of the conversations. It steps back to the start under the conversation, and slides in again when it
            opens. A swipe back drives both levels through the states of that slide, and they finish it from there.
          -->
          <div
            ref="list-level"
            tabindex="-1"
            :inert="!listOpen"
            :class="[
              'absolute inset-0 outline-none duration-340 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none',
              swipingBack ? 'transition-none' : 'transition-[transform,opacity]',
              listOpen ? '' : '-translate-x-1/4 opacity-0',
            ]"
            :style="swipingBack ? { transform: `translateX(${-25 * (1 - backProgress)}%)`, opacity: backProgress } : undefined"
            @transitionend.self="hitTest()"
          >
            <ChatSessionsDrawer
              v-model="listOpen"
              desktop-mode="floating"
              desktop
              @open-character-settings="characterId => openCharacterPage(`/settings/airi-card/${encodeURIComponent(characterId)}`)"
            />
          </div>

          <div
            ref="chat-level"
            :inert="listOpen"
            :class="[
              'absolute inset-0 flex flex-col duration-340 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none',
              swipingBack ? 'transition-none' : 'transition-transform',
              listOpen ? 'translate-x-full' : '',
            ]"
            :style="swipingBack ? { transform: `translateX(${backProgress * 100}%)` } : undefined"
            @transitionend.self="hitTest()"
          >
            <!--
              The conversation opens under two islands, 8px inside the panel: the conversation, which goes back to the
              list, and the buttons of the chat. The conversation island is as wide as its names.
            -->
            <div v-if="!danmaku" :class="['pointer-events-none absolute inset-x-0 top-0 z-30 flex items-center gap-1.5 p-2 pb-1']">
              <div :class="['pointer-events-auto mr-auto min-w-0', dockStandIn ? 'opacity-0' : '']">
                <Dock ref="conversation-island" variant="blurry" size="md" :class="['min-w-0']">
                  <ChatConversationButton layout="names" @click="listOpen = true" />
                </Dock>
              </div>
              <div :class="['pointer-events-auto shrink-0', dockStandIn ? 'opacity-0' : '']">
                <Dock ref="chat-island" variant="blurry" size="md">
                  <ChatSpeechMuteButton variant="dock" />
                  <DockButton v-bind="danmakuControl" @click="toggleDanmaku" />
                  <ChatWindowStyleMenu variant="dock" />
                </Dock>
              </div>
            </div>
            <!--
              The message feed keeps its dock, over the history. The dock sits on the side away from the character. A character on the left mirrors the row
              and the dock, so the fold button stays at the outer end. A dock that stands up sits at the
              middle of the side of the character, with the island of the feed below it. Closed, it shrinks into a narrow
              bar. The dock stands 10px from the window edge, past the 10px hover scrollbar there, so it never covers the
              scrollbar. Closed, only its bar opens it. Its 16px padding on the other sides is the zone that keeps an open
              dock open, and the scrollbar is outside it. The zone takes no pointer, so the history under it still takes
              hover, wheel, and clicks. A dock that stands up stays over the composer layer of `ChatViewportLayout`
              (z-index 20), so a tall composer or setup callout cannot cover it.
            -->
            <div
              v-if="danmaku"
              ref="dock-zone"
              :class="verticalDock
                ? ['pointer-events-none absolute top-1/2 z-30 w-12 flex flex-col items-center gap-2 py-4', dockMirrored ? 'left-2.5 pr-4' : 'right-2.5 pl-4']
                : ['absolute inset-x-0 top-3 z-30 flex items-center gap-2 px-4', dockMirrored ? 'flex-row-reverse' : '']"
              :style="verticalDock ? verticalDockZoneStyle : undefined"
            >
              <!--
                The dock stays over the island, so the island can hide under its edge. A dock that stands up draws its
                shadow on this wrapper, because the clip that turns it into its bar would cut a box shadow.
              -->
              <div :class="['relative z-1 min-w-0', verticalDock ? 'drop-shadow-md' : '', dockStandIn ? 'pointer-events-none opacity-0' : '']">
                <Dock
                  ref="dock"
                  variant="blurry"
                  :orientation="verticalDock ? 'vertical' : 'horizontal'"
                  :tooltip-side="dockTooltipSide"
                  :shadow="!verticalDock"
                  :class="['pointer-events-auto min-w-0', !verticalDock && dockMirrored ? 'flex-row-reverse' : '']"
                >
                  <DockButton v-bind="foldControl" @click="foldChat()" />
                  <ChatMoveGrip variant="dock" :vertical="verticalDock" :tooltip-side="dockTooltipSide" v-on="gripListeners" />
                  <!--
                    The conversation button opens the list of the conversations on the panel, with the window buttons and
                    the characters beside it. Its title is the only part of the dock that shrinks.
                  -->
                  <ChatConversationButton :layout="verticalDock ? 'avatar' : 'title'" :mirrored="dockMirrored" @click="listOpen = true" />
                  <DockSeparator />
                  <div :class="['flex shrink-0 items-center', verticalDock ? 'flex-col' : dockMirrored ? 'flex-row-reverse' : '']">
                    <ChatSpeechMuteButton variant="dock" />
                    <DockButton v-bind="danmakuControl" @click="toggleDanmaku" />
                    <DockButton v-bind="pinControl" @click="togglePinned">
                      <ChatPinIcon :together="attached" :pressed="pinControl.pressed" :class="['size-4']" />
                    </DockButton>
                    <ChatWindowStyleMenu variant="dock" />
                  </div>
                </Dock>
              </div>
              <!--
                The settings of the message feed are an island of their own while the feed is on. It buds off the dock
                on the side that leaves the dock in place, and goes back under the dock when the feed turns off. Under a
                dock that stands up, the island waits until the dock has grown out of its bar. It fades before the dock
                turns, and buds off the dock again after.
              -->
              <div :class="['relative z-0 shrink-0 transition-opacity duration-80', dockOpenInTurn === undefined ? '' : 'opacity-0']">
                <TransitionBud :from="verticalDock ? 'top' : dockMirrored ? 'right' : 'left'" :delay="verticalDock ? 160 : 0">
                  <Dock
                    v-if="dockOpen && dockOpenInTurn === undefined"
                    ref="feed-dock"
                    variant="blurry"
                    :tooltip-side="dockTooltipSide"
                    :class="['pointer-events-auto relative z-0 shrink-0']"
                  >
                    <ChatDanmakuFeedMenu variant="dock" />
                  </Dock>
                </TransitionBud>
              </div>
            </div>

            <!-- The part of the window where the message feed shows messages. -->
            <div ref="feed-area" :class="['pointer-events-none absolute inset-x-0 bottom-0']" :style="{ top: `${feedTop}px` }" />

            <div :class="['relative min-h-0 flex-1']">
              <!--
                TODO: When Windows and Linux draw native glass behind a transparent window, the floating panel there can
                use the chat window surfaces too. Then `glassBackdrop` only needs to check the danmaku feed.
              -->
              <InteractiveArea
                ref="interactive-area"
                v-model:composer-folded="composerFolded"
                floating
                :glass-backdrop="glassBackdrop"
                :composer-foldable="danmaku"
                :dock-side="verticalDock && dockOpen ? (dockMirrored ? 'left' : 'right') : undefined"
                :right-resize-band="rightResizeBand"
                :passive="passiveFeed"
                :expired-before="expiredBefore"
                :head-inset="ISLAND_ROOM"
                :history-top="danmaku ? feedTop : 0"
                :settled-width="shell.settledWidth.value"
              />
            </div>
          </div>
        </div>
        <!-- Stands in for the buttons of the chat while they turn. The pill has the surface of a blurry `Dock`. -->
        <div ref="dock-stage" inert :class="['pointer-events-none absolute inset-0 z-31']">
          <div
            ref="dock-pill"
            data-pill
            :class="[
              'absolute rounded-full',
              'bg-neutral-50/80 shadow-md backdrop-blur-[12px] dark:bg-neutral-800/70',
              dockStandIn ? '' : 'invisible',
            ]"
          />
        </div>
        <!--
          The corners are buttons that take keyboard focus and the arrow keys. The edges take only the pointer. The
          handles paint nothing, so they mark that the window takes the pointer over them.
        -->
        <component
          :is="isResizeCorner(edge) ? 'button' : 'div'"
          v-for="edge in resizeHandles"
          :key="edge"
          data-takes-pointer
          :aria-label="isResizeCorner(edge) ? resizeCornerLabels[edge] : undefined"
          :class="[
            'absolute z-1000 touch-none outline-none',
            isResizeCorner(edge) ? 'rounded-full focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary-300' : '',
            resizeHandleClasses[edge],
          ]"
          @pointerdown="holdPointer($event, edge)"
          @pointermove="resizeWithHeldPointer"
          @lostpointercapture="releasePointer"
          @keydown="handleArrowKey($event, (delta: WindowDelta) => resizeBy({ ...delta, direction: edge }))"
        />
        <!--
          The border frames the whole window, the column included. Its corners are as round as the islands of the column,
          the tighter corners at the window edge, so no corner of an island reaches past it.
        -->
        <WindowResizeBorder :shown="(nearResizeEdge || nearResizeEdgeFor250Ms) && !moving" :class="[panelShown ? 'rounded-[20px]' : 'rounded-[28px]']" />
        <ChatMagnetEdge :magnet="magnet" />
      </div>
    </Transition>
  </div>
</template>

<style scoped>
/*
 * The chat folds into the bottom corner beside the character: bottom-right
 * when the chat is on the left of the character, bottom-left when it is on
 * the right.
 *
 * The column rides on the edge of the panel that unfolds. It moves over the width of the panel and is clipped from the
 * top with it, along the same curve, so the gap between the two stays the same in every frame. It shows only for the
 * last part of the way.
 */
.chat-floating-fold-right-enter-active,
.chat-floating-fold-right-leave-active,
.chat-floating-fold-left-enter-active,
.chat-floating-fold-left-leave-active {
  --fold: 380ms cubic-bezier(0.2, 0.8, 0.2, 1);

  transition:
    transform var(--fold),
    opacity 380ms ease;
}

.chat-floating-fold-right-enter-active,
.chat-floating-fold-right-leave-active {
  transform-origin: bottom right;
}

.chat-floating-fold-left-enter-active,
.chat-floating-fold-left-leave-active {
  transform-origin: bottom left;
}

.chat-floating-fold-right-enter-from,
.chat-floating-fold-right-leave-to,
.chat-floating-fold-left-enter-from,
.chat-floating-fold-left-leave-to {
  transform: scale(0.94);
  opacity: 0;
}

.chat-floating-fold-right-enter-active .chat-panel,
.chat-floating-fold-right-leave-active .chat-panel,
.chat-floating-fold-left-enter-active .chat-panel,
.chat-floating-fold-left-leave-active .chat-panel {
  transition: clip-path var(--fold);
}

.chat-floating-fold-right-enter-from .chat-panel,
.chat-floating-fold-right-leave-to .chat-panel {
  clip-path: inset(100% 0 0 100% round 28px);
}

.chat-floating-fold-left-enter-from .chat-panel,
.chat-floating-fold-left-leave-to .chat-panel {
  clip-path: inset(100% 100% 0 0 round 28px);
}

.chat-floating-fold-right-enter-to .chat-panel,
.chat-floating-fold-right-leave-from .chat-panel,
.chat-floating-fold-left-enter-to .chat-panel,
.chat-floating-fold-left-leave-from .chat-panel {
  clip-path: inset(0 0 0 0 round 28px);
}

.chat-floating-fold-right-enter-active .chat-column,
.chat-floating-fold-left-enter-active .chat-column {
  transition:
    translate var(--fold),
    clip-path var(--fold),
    opacity 180ms ease 80ms;
}

.chat-floating-fold-right-leave-active .chat-column,
.chat-floating-fold-left-leave-active .chat-column {
  transition:
    translate var(--fold),
    clip-path var(--fold),
    opacity 80ms ease;
}

.chat-floating-fold-right-enter-from .chat-column,
.chat-floating-fold-right-leave-to .chat-column {
  translate: calc(100vw - 4rem) 0;
  clip-path: inset(100% 0 0 0);
  opacity: 0;
}

.chat-floating-fold-left-enter-from .chat-column,
.chat-floating-fold-left-leave-to .chat-column {
  translate: calc(4rem - 100vw) 0;
  clip-path: inset(100% 0 0 0);
  opacity: 0;
}

.chat-floating-fold-right-enter-to .chat-column,
.chat-floating-fold-right-leave-from .chat-column,
.chat-floating-fold-left-enter-to .chat-column,
.chat-floating-fold-left-leave-from .chat-column {
  clip-path: inset(0 0 0 0);
}

/*
 * The bubbles change between glass and solid fills while the panel leaves or comes back. Only the bubbles have the
 * transition: an inherited property on every element of a long history starts hundreds of animations.
 */
.chat-shell-moving :deep(.chat-message-item-container) {
  transition: 300ms ease;
  transition-property: background-color, box-shadow;
}

/*
 * The composer and its text change their sizes between the panel and the feed, and the space below the composer moves
 * from its layer into the composer. The messages rest on the composer, so all of it has the time and the curve of the
 * turn.
 */
.chat-shell-moving :deep(.chat-composer),
.chat-shell-moving :deep(.chat-composer textarea),
.chat-shell-moving :deep([data-testid='chat-composer-layer']) {
  transition: 340ms cubic-bezier(0.32, 0.72, 0, 1);
}

.chat-shell-moving :deep(.chat-composer) {
  interpolate-size: allow-keywords;
  transition-property: height, padding, margin, border-width, background-color, border-color, opacity, visibility;
}

.chat-shell-moving :deep(.chat-composer textarea) {
  transition-property: min-height, padding, color, background-color;
}

.chat-shell-moving :deep([data-testid='chat-composer-layer']) {
  transition-property: margin-bottom;
}

/*
 * The tab of the composer takes room over it. At once, that would push the messages. It leaves by itself, also when the
 * turn ends a frame before it.
 */
:deep(.chat-composer-tab-enter-active),
:deep(.chat-composer-tab-leave-active) {
  transition: 340ms cubic-bezier(0.32, 0.72, 0, 1);
  transition-property: height, opacity;
}

:deep(.chat-composer-tab-enter-from),
:deep(.chat-composer-tab-leave-to) {
  height: 0;
  opacity: 0;
}

@media (prefers-reduced-motion: reduce) {
  .chat-floating-fold-right-enter-active,
  .chat-floating-fold-right-leave-active,
  .chat-floating-fold-left-enter-active,
  .chat-floating-fold-left-leave-active,
  .chat-floating-fold-right-enter-active .chat-panel,
  .chat-floating-fold-right-leave-active .chat-panel,
  .chat-floating-fold-left-enter-active .chat-panel,
  .chat-floating-fold-left-leave-active .chat-panel,
  .chat-floating-fold-right-enter-active .chat-column,
  .chat-floating-fold-right-leave-active .chat-column,
  .chat-floating-fold-left-enter-active .chat-column,
  .chat-floating-fold-left-leave-active .chat-column {
    transition: none;
  }
}
</style>

<route lang="yaml">
meta:
  layout: stage
</route>
